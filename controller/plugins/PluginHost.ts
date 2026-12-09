/*  nodejs-poolController.  An application to control pool equipment.
Copyright (C) 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026.
Russell Goldin, tagyoureit.  russ.goldin@gmail.com

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

// Loads one plugin (Pool Assist, the SWG Assist Model Bench) from a built bundle and can reload it without restarting njsPC
// (upstream-drafts/pool-assist-plugin-design.md sections 5 and 7). It owns everything the plugin registers (routes, events, the History source,
// timers), so a stop can release all of it, and it wraps every call into the plugin so a failure there is logged and counted, never thrown
// into njsPC.
//
// Folders, under <njsPC>/plugins/<name>/ (outside dist/, so an njsPC build leaves them alone):
//   current/   <name>.js and manifest.json: what is loaded at start-up
//   prev/      the last good one (rollback: reload ?use=prev)
//   incoming/  a new build copied in over ssh; reload moves it to current and current to prev
// manifest.json: { name, version, apiVersion, commit, builtAt, sha256 (of the .js), tested }.
//
// Guards:
//   - a bundle is checked (manifest, sha256, API version, tested) before the running plugin is touched; start() has START_TIMEOUT_MS
//   - every route, event, History call, timer and https callback is wrapped; FAIL_LIMIT failures in FAIL_WINDOW_MS stop the plugin until a reload
//   - START_FAIL_LIMIT failed starts in a row (counted across njsPC restarts) and the plugin is not loaded at start-up until a reload
//   - each plugin instance gets its own API object, dead after the instance stops: old code still running cannot act through it
//   - the event loop's delay is watched all the time, and a plugin call that blocks more than BLOCK_WARN_MS is logged
//   - reloads need the token set in config.json (plugins.<name>.token); there is no way to upload code over HTTP
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import { monitorEventLoopDelay, IntervalHistogram } from 'perf_hooks';
import { API_VERSION, BackupFileSpec, GET_ONLY_PREFIXES, HostApi, MOUNT_PREFIXES, MountPrefix, PluginEvent, PluginHistorySource, PluginManifest, PluginModule, PluginRouter } from './HostApi';
import { capabilities, CapabilityDecl, CapabilityRegistry } from './Registry';

export const START_TIMEOUT_MS = 10000;
export const STOP_TIMEOUT_MS = 30000;
export const FAIL_LIMIT = 5;
export const FAIL_WINDOW_MS = 10 * 60000;
export const START_FAIL_LIMIT = 3;
export const BLOCK_WARN_MS = 250;
export const HEAP_WARN_BYTES = 40 * 1024 * 1024;
// The heap is sampled every HEAP_SAMPLE_MS; a restart is advised only when even the lowest sample of the last HEAP_FLOOR_MS is HEAP_WARN_BYTES above the heap
// at the first load. A replay or a reload grows the heap for a few minutes and gives it back, which is not a leak (2026-12-06: the flag showed after each one).
export const HEAP_SAMPLE_MS = 60 * 1000, HEAP_FLOOR_MS = 10 * 60 * 1000;

// What the host needs from njsPC to build each instance's API: the parts that read njsPC (PoolAssistApi.ts) and the plumbing.
export interface PluginHostDeps {
    name: string;
    baseDir: string;                       // <njsPC>/plugins/<name>
    dataDir: string;                       // <njsPC>/data
    logger: { error(m: string): void; warn(m: string): void; info(m: string): void; verbose(m: string): void; debug(m: string): void; };
    hostVersion: string; hostCommit?: string;
    settings(): { enabled?: boolean; token?: string };
    njs(): Pick<HostApi, 'config' | 'data' | 'shared'>;   // fresh each instance
    advice: { get(kind: 'cya' | 'acid'): any; set(kind: 'cya' | 'acid', v: any): void; };
    historyRegistry(): { register(src: any): void; unregister(id: string): void } | undefined;
    newRouter(): any;                      // express.Router()
    registry?: CapabilityRegistry;         // the process's (Registry.ts capabilities) unless given (tests)
    timeouts?: { startMs?: number; stopMs?: number };   // tests only
}

interface Instance {
    mod: PluginModule; manifest: PluginManifest; sha256?: string; from: string; loadedAt: number; alive: { on: boolean };
    routers: Map<string, any>; handlers: { ev: PluginEvent; fn: (now: number) => any }[]; history: string[];
    timers: Set<NodeJS.Timeout>; backupFiles: BackupSpec[]; regListeners: (() => void)[];
}

export function apiCompatible(plugin: string, host: string = API_VERSION): boolean {
    const p = String(plugin || '').split('.').map(Number), h = host.split('.').map(Number);
    return p.length >= 2 && isFinite(p[0]) && isFinite(p[1]) && p[0] === h[0] && p[1] <= h[1];
}
export function sha256Of(file: string): string { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

export class PluginHost {
    private inst: Instance | undefined;
    private failures: number[] = [];
    private lastError: string | undefined;
    private disabled: string | undefined;          // why the plugin was stopped by the host (until a reload)
    private reloading = false;
    private heapAtFirstLoad: number | undefined;
    private heapSamples: { t: number; used: number }[] = [];
    // The heap the plugin settles at: the lowest sample of its second HEAP_FLOOR_MS after the first load, once its files are read into memory (2026-12-07: the
    // bench keeps its row files in memory, some 40 MB, read in the background after a start, and against the heap at the first load that looked like a leak).
    private firstLoadAt: number | undefined;
    private heapSettled: number | undefined;
    private heapTimer: any;
    private lag: IntervalHistogram | undefined;
    private worstBlock: { ms: number; what: string; at: string } | undefined;
    private reloads = 0;
    constructor(private deps: PluginHostDeps) { }
    private get registry(): CapabilityRegistry { return this.deps.registry || capabilities; }

    // ------------------------------------------------------------ state across restarts (failed starts in a row)
    private stateFile(): string { return path.join(this.deps.dataDir, `.${this.deps.name}-host.json`); }
    private readState(): { startFailures: number; lastError?: string; backupFiles?: BackupSpec[] } {
        try {
            const s = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8'));
            return { startFailures: Number(s.startFailures) || 0, lastError: s.lastError, backupFiles: Array.isArray(s.backupFiles) ? normalizeSpecs(s.backupFiles) : undefined };
        }
        catch (err) { return { startFailures: 0 }; }
    }
    // Writes the host state; the remembered backup list is kept unless given.
    private writeState(s: { startFailures: number; lastError?: string; backupFiles?: BackupSpec[] }) {
        try {
            const keep = typeof s.backupFiles === 'undefined' ? this.readState().backupFiles : s.backupFiles;
            fs.mkdirSync(this.deps.dataDir, { recursive: true });
            fs.writeFileSync(this.stateFile(), JSON.stringify(Object.assign({}, s, { backupFiles: keep })), 'utf8');
        }
        catch (err) { this.deps.logger.warn(`${this.deps.name}: could not save the host state: ${err && err.message}`); }
    }

    // ------------------------------------------------------------ guards
    public watchEventLoop() {
        if (!this.heapTimer) {
            try { this.heapTimer = setInterval(() => this.sampleHeap(), HEAP_SAMPLE_MS); if (this.heapTimer && this.heapTimer.unref) this.heapTimer.unref(); }
            catch (err) { this.heapTimer = undefined; }
        }
        if (this.lag) return;
        try { this.lag = monitorEventLoopDelay({ resolution: 20 }); this.lag.enable(); }
        catch (err) { this.lag = undefined; }
    }
    // A failure inside the plugin: logged, counted, and past the limit the plugin is stopped until the next reload.
    private fail(what: string, err: any) {
        const msg = `${what}: ${err && err.message ? err.message : err}`;
        this.lastError = `${new Date().toISOString()} ${msg}`;
        this.deps.logger.error(`${this.deps.name} (${this.inst ? this.inst.manifest.version : '?'}): ${msg}`);
        const now = Date.now();
        this.failures = this.failures.filter(t => now - t < FAIL_WINDOW_MS).concat([now]);
        if (this.failures.length >= FAIL_LIMIT && this.inst && !this.reloading) {
            this.disabled = `${FAIL_LIMIT} failures in ${FAIL_WINDOW_MS / 60000} minutes (last: ${msg})`;
            this.deps.logger.error(`${this.deps.name}: stopped after ${this.disabled}. It stays off until it is reloaded.`);
            void this.unload('too many failures');
        }
    }
    private timed<T>(what: string, fn: () => T): T {
        const t0 = Date.now();
        try { return fn(); }
        finally {
            const ms = Date.now() - t0;
            if (ms > BLOCK_WARN_MS) {
                if (!this.worstBlock || ms > this.worstBlock.ms) this.worstBlock = { ms: ms, what: what, at: new Date().toISOString() };
                this.deps.logger.warn(`${this.deps.name}: ${what} held njsPC for ${ms} ms.`);
            }
        }
    }
    // Calls into the plugin, catching both a throw and a rejected promise.
    private call(what: string, fn: () => any): any {
        try {
            const r = this.timed(what, fn);
            if (r && typeof r.then === 'function') return r.then((x: any) => x, (err: any) => { this.fail(what, err); return undefined; });
            return r;
        }
        catch (err) { this.fail(what, err); return undefined; }
    }

    // ------------------------------------------------------------ the API one instance gets
    private buildApi(inst: Instance): HostApi {
        const d = this.deps, alive = inst.alive;
        const live = () => { if (!alive.on) throw new Error(`a stopped ${d.name} instance tried to use njsPC`); };
        const guard = <F extends (...a: any[]) => any>(f: F): F => ((...a: any[]) => { live(); return f(...a); }) as any;
        const njs = d.njs();
        const wrapGroup = (g: any) => { const o: any = {}; for (const k of Object.keys(g)) o[k] = typeof g[k] === 'function' ? guard(g[k]) : g[k]; return o; };
        const timers = inst.timers;
        const setT = (fn: () => void, ms: number) => {
            live();
            const h = setTimeout(() => { timers.delete(h); if (alive.on) this.call('a timer', fn); }, ms);
            timers.add(h);
            return h as any;
        };
        const host = this;
        return {
            apiVersion: API_VERSION,
            host: { version: d.hostVersion, commit: d.hostCommit },
            get dataDir() { live(); return d.dataDir; },
            logger: {
                error: (m: string) => { if (alive.on) d.logger.error(m); }, warn: (m: string) => { if (alive.on) d.logger.warn(m); },
                info: (m: string) => { if (alive.on) d.logger.info(m); }, verbose: (m: string) => { if (alive.on) d.logger.verbose(m); },
                debug: (m: string) => { if (alive.on) d.logger.debug(m); }
            },
            now: () => Date.now(),
            config: wrapGroup(njs.config),
            data: wrapGroup(njs.data),
            shared: njs.shared,
            publish: {
                advice: guard((kind: 'cya' | 'acid', v: any) => {
                    if (JSON.stringify(d.advice.get(kind) || null) !== JSON.stringify(v)) d.advice.set(kind, v);
                }),
                currentAdvice: (kind: 'cya' | 'acid') => d.advice.get(kind)
            },
            history: {
                register: guard((src: PluginHistorySource) => {
                    const reg = d.historyRegistry();
                    if (!reg) return;
                    const wrapped = {
                        id: src.id, name: src.name,
                        kinds: () => alive.on ? (host.call(`History kinds`, () => src.kinds()) || []) : [],
                        series: (k: string[], a: number, b: number) => alive.on ? (host.call(`History series`, () => src.series(k, a, b)) || {}) : {}
                    };
                    reg.register(wrapped);
                    if (inst.history.indexOf(src.id) < 0) inst.history.push(src.id);
                })
            },
            routes: {
                router: guard(() => d.newRouter() as PluginRouter),
                mount: guard((prefix: string, router: PluginRouter) => {
                    if (MOUNT_PREFIXES.indexOf(prefix as MountPrefix) < 0) throw new Error(`a plugin may not mount routes at ${prefix} (only ${MOUNT_PREFIXES.join(', ')})`);
                    inst.routers.set(prefix, router);
                })
            },
            events: { on: guard((ev: PluginEvent, fn: (now: number) => any) => { inst.handlers.push({ ev: ev, fn: fn }); }) },
            timers: {
                setTimeout: setT,
                clear: (h: any) => { clearTimeout(h); timers.delete(h); },
                sleep: (ms: number) => new Promise<void>(resolve => { setT(resolve, ms); })
            },
            net: { httpsGetJson: guard((url: string, opts: { timeoutMs: number; maxBytes?: number; userAgent?: string }) => httpsGetJson(url, opts)) },
            registry: {
                provide: guard((decl: CapabilityDecl) => {
                    const err = this.registry.provide(d.name, Object.assign({}, decl, {
                        ready: typeof decl.ready === 'function' ? () => alive.on ? this.timed(`${decl.id} ready`, () => decl.ready!()) : 'its plugin stopped' : undefined,
                        impl: this.guardImpl(decl.id, decl.impl, alive)
                    }));
                    if (err) throw new Error(err);
                }),
                withdraw: guard((id: string) => { this.registry.withdraw(d.name, id); }),
                get: guard((id: string, version: string) => this.registry.get(id, version)),
                status: guard((id: string) => this.registry.status(id)),
                list: guard(() => this.registry.list()),
                onChange: guard((fn: () => void) => { inst.regListeners.push(this.registry.onChange(() => { if (alive.on) this.call('a registry change', fn); })); })
            },
            backup: {
                declareFiles: guard((files: BackupFileSpec[]) => {
                    inst.backupFiles = normalizeSpecs(files);
                    // remembered, so a backup taken while the plugin is not loaded still holds its files
                    const st = this.readState();
                    if (JSON.stringify(st.backupFiles || []) !== JSON.stringify(inst.backupFiles)) this.writeState({ startFailures: st.startFailures, lastError: st.lastError, backupFiles: inst.backupFiles });
                })
            }
        };
    }

    // A plugin's implementation as others get it: each function called through the guards (counted as this plugin's failure when it throws), and
    // returning undefined once the instance stopped. Values that are not functions are passed as they are.
    private guardImpl(id: string, impl: any, alive: { on: boolean }): any {
        if (typeof impl === 'function') return (...a: any[]) => alive.on ? this.call(id, () => impl(...a)) : undefined;
        if (!impl || typeof impl !== 'object') return impl;
        const o: any = {};
        for (const k of Object.keys(impl)) o[k] = typeof impl[k] === 'function' ? (...a: any[]) => alive.on ? this.call(`${id}.${k}`, () => impl[k](...a)) : undefined : impl[k];
        return o;
    }

    // ------------------------------------------------------------ what njsPC calls
    // An event for the plugin (an automatic check, new readings). Never throws; not awaited by the caller.
    public emit(ev: PluginEvent, now: number = Date.now()) {
        const inst = this.inst;
        if (!inst) return;
        for (const h of inst.handlers.filter(x => x.ev === ev)) this.call(`the ${ev} event`, () => h.fn(now));
    }
    // A route prefix the plugin may mount: requests go to its router, or get 503 while it is not loaded.
    public dispatcher(prefix: string) {
        return (req: any, res: any, next: any) => {
            const inst = this.inst;
            const r = inst ? inst.routers.get(prefix) : undefined;
            if (GET_ONLY_PREFIXES.indexOf(prefix as MountPrefix) >= 0 && req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).set('Allow', 'GET').send({ error: `${prefix} answers GET only.` });
            if (!r) return res.status(503).send({ error: `The Model Bench (${this.deps.name}) is not loaded.`, plugin: this.status() });
            try { return this.timed(`${req.method} ${prefix}${req.path === '/' ? '' : req.path}`, () => r(req, res, (err?: any) => { if (err) this.fail(`${req.method} ${prefix}${req.path}`, err); next(err); })); }
            catch (err) { this.fail(`${req.method} ${prefix}${req.path}`, err); next(err); }
        };
    }
    // The data files the plugin declared for njsPC's backup: the running instance's, else the last ones declared.
    public backupFiles(): string[] { return this.backupSpecs().map(s => s.name); }
    private backupSpecs(): BackupSpec[] { return this.inst ? this.inst.backupFiles.slice() : (this.readState().backupFiles || []); }
    // The declared files as they are now, for the backup zip (a file not there yet is left out).
    public readBackupFiles(): { name: string; text: string }[] {
        const out: { name: string; text: string }[] = [];
        for (const spec of this.backupSpecs()) {
            const name = spec.name;
            try {
                const f = path.join(this.deps.dataDir, name);
                if (!fs.existsSync(f)) continue;
                let text = fs.readFileSync(f, 'utf8');
                if (spec.dropLinesWhere) text = dropLines(text, spec.dropLinesWhere.field, spec.dropLinesWhere.equals);
                out.push({ name: name, text: text });
            }
            catch (err) { this.deps.logger.warn(`${this.deps.name}: could not read ${name} for the backup: ${err && err.message}`); }
        }
        return out;
    }
    // A restore: the plugin is stopped, the files are written back, and the plugin is started again. Only the files the plugin declared (now or
    // last time) are written: a backup cannot put any other file into njsPC's data folder (poolConfig.json, say).
    public async restoreFiles(files: { name: string; text: string }[]): Promise<{ restored: string[]; errors: string[] }> {
        const res = { restored: [] as string[], errors: [] as string[] };
        const declared = this.backupFiles();
        for (const f of files || []) if (f && declared.indexOf(f.name) < 0) res.errors.push(`${f && f.name}: not a file this plugin declared; not restored`);
        const list = (files || []).filter(f => f && validFileName(f.name) && declared.indexOf(f.name) >= 0 && typeof f.text === 'string');
        if (!list.length) return res;
        const was = !!this.inst;
        if (was) await this.unload('restore');
        for (const f of list) {
            try {
                const file = path.join(this.deps.dataDir, f.name);
                fs.mkdirSync(this.deps.dataDir, { recursive: true });
                fs.writeFileSync(`${file}.tmp`, f.text, 'utf8');
                fs.renameSync(`${file}.tmp`, file);
                res.restored.push(f.name);
            }
            catch (err) { res.errors.push(`${f.name}: ${err && err.message}`); }
        }
        if (was) {
            const r = await this.reload('current', true);
            if (!r.ok) res.errors.push(`the plugin did not start again: ${r.error}`);
        }
        this.deps.logger.info(`${this.deps.name}: restored ${res.restored.join(', ') || 'nothing'}${res.errors.length ? `; ${res.errors.join('; ')}` : ''}.`);
        return res;
    }
    public loaded(): boolean { return !!this.inst; }

    public status(): any {
        const inst = this.inst;
        let pstatus: any;
        if (inst) pstatus = this.call('status', () => inst.mod.status());
        const st = this.readState();
        return {
            name: this.deps.name, hostApi: API_VERSION, hostVersion: this.deps.hostVersion, hostCommit: this.deps.hostCommit,
            loaded: !!inst, from: inst ? inst.from : undefined, manifest: inst ? inst.manifest : undefined, sha256: inst ? inst.sha256 : undefined,
            loadedAt: inst ? new Date(inst.loadedAt).toISOString() : undefined, reloads: this.reloads,
            disabled: this.disabled, startFailures: st.startFailures, lastError: this.lastError || st.lastError,
            failuresLast10Min: this.failures.filter(t => Date.now() - t < FAIL_WINDOW_MS).length,
            timers: inst ? inst.timers.size : 0, handlers: inst ? inst.handlers.length : 0, routes: inst ? Array.from(inst.routers.keys()) : [],
            eventLoop: this.lag ? { maxMs: Math.round(this.lag.max / 1e6), p99Ms: Math.round(this.lag.percentile(99) / 1e6), meanMs: Math.round(this.lag.mean / 1e6) } : undefined,
            worstBlock: this.worstBlock,
            heap: this.heapNote(),
            plugin: pstatus
        };
    }
    // One heap sample (every HEAP_SAMPLE_MS); the samples of the last HEAP_FLOOR_MS are kept.
    public sampleHeap(now: number = Date.now(), used: number = process.memoryUsage().heapUsed) {
        this.heapSamples.push({ t: now, used: used });
        while (this.heapSamples.length && this.heapSamples[0].t < now - HEAP_FLOOR_MS) this.heapSamples.shift();
        if (typeof this.heapSettled !== 'number' && typeof this.firstLoadAt === 'number' && now - this.firstLoadAt >= 2 * HEAP_FLOOR_MS) {
            const second = this.heapSamples.filter(x => x.t >= this.firstLoadAt! + HEAP_FLOOR_MS);
            if (second.length) this.heapSettled = Math.min(...second.map(x => x.used));
        }
    }
    // The heap now, its growth since the first load, and the growth that stayed: the lowest sample of the last HEAP_FLOOR_MS (once the samples cover that long)
    // against the heap the plugin settled at (heapSettled; nothing before that is known). A restart is advised after a reload only when that floor is
    // HEAP_WARN_BYTES above it: old builds kept alive, not a replay's working memory or the bench's files in memory.
    public heapNote(now: number = Date.now(), used: number = process.memoryUsage().heapUsed): any {
        const grown = typeof this.heapAtFirstLoad === 'number' ? used - this.heapAtFirstLoad : undefined;
        const base = this.heapSettled;
        const recent = this.heapSamples.filter(x => x.t >= now - HEAP_FLOOR_MS);
        const covered = recent.length > 0 && now - recent[0].t >= HEAP_FLOOR_MS - HEAP_SAMPLE_MS;
        const floor = covered ? Math.min(used, ...recent.map(x => x.used)) : undefined;
        const kept = typeof base === 'number' && typeof floor === 'number' ? floor - base : undefined;
        return {
            usedMb: Math.round(used / 1048576), grownMb: typeof grown === 'number' ? Math.round(grown / 1048576) : undefined,
            keptMb: typeof kept === 'number' ? Math.round(kept / 1048576) : undefined,
            restartAdvised: typeof kept === 'number' && this.reloads > 0 && kept > HEAP_WARN_BYTES
        };
    }

    // ------------------------------------------------------------ load, start, stop
    private dir(which: 'current' | 'prev' | 'incoming'): string { return path.join(this.deps.baseDir, which); }
    // Reads and checks a bundle folder without loading it.
    public check(dir: string, force: boolean = false): { ok: true; manifest: PluginManifest; js: string; sha256: string } | { ok: false; error: string } {
        const js = path.join(dir, `${this.deps.name}.js`), mf = path.join(dir, 'manifest.json');
        if (!fs.existsSync(js) || !fs.existsSync(mf)) return { ok: false, error: `no ${this.deps.name}.js and manifest.json in ${dir}` };
        let manifest: any;
        try { manifest = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (err) { return { ok: false, error: `manifest.json: ${err.message}` }; }
        if (!manifest || manifest.name !== this.deps.name) return { ok: false, error: `the manifest is for ${manifest && manifest.name}, not ${this.deps.name}` };
        if (!apiCompatible(manifest.apiVersion)) return { ok: false, error: `built for host API ${manifest.apiVersion}; this njsPC has ${API_VERSION}` };
        const sha = sha256Of(js);
        if (manifest.sha256 !== sha) return { ok: false, error: 'the bundle does not match its manifest (sha256)' };
        if (manifest.tested !== true && !force) return { ok: false, error: 'the build is not marked tested (build it with the release script, or reload with force)' };
        return { ok: true, manifest: manifest, js: js, sha256: sha };
    }
    // Starts a plugin module (a loaded bundle, or a module object for tests). Throws when it does not start; everything it registered is released.
    public async startModule(mod: PluginModule, from: string, sha256?: string): Promise<void> {
        if (this.inst) throw new Error('a plugin instance is already running');
        if (!mod || typeof mod.start !== 'function' || typeof mod.stop !== 'function' || typeof mod.status !== 'function' || !mod.manifest) throw new Error('the bundle does not export manifest, start, stop and status');
        if (!apiCompatible(mod.manifest.apiVersion)) throw new Error(`built for host API ${mod.manifest.apiVersion}; this njsPC has ${API_VERSION}`);
        const inst: Instance = { mod: mod, manifest: mod.manifest, sha256: sha256, from: from, loadedAt: Date.now(), alive: { on: true }, routers: new Map(), handlers: [], history: [], timers: new Set(), backupFiles: [], regListeners: [] };
        const api = this.buildApi(inst);
        this.inst = inst;
        try {
            await withTimeout(Promise.resolve().then(() => this.timed('start', () => mod.start(api))), (this.deps.timeouts && this.deps.timeouts.startMs) || START_TIMEOUT_MS, 'start did not finish');
        }
        catch (err) {
            this.inst = undefined;
            this.release(inst);
            throw err;
        }
        if (typeof this.heapAtFirstLoad !== 'number') { this.heapAtFirstLoad = process.memoryUsage().heapUsed; this.firstLoadAt = Date.now(); }
        this.deps.logger.info(`${this.deps.name} ${inst.manifest.version}${inst.manifest.commit ? ` (${String(inst.manifest.commit).slice(0, 8)})` : ''} started from ${from}.`);
    }
    private release(inst: Instance) {
        inst.alive.on = false;
        for (const h of Array.from(inst.timers)) clearTimeout(h);
        inst.timers.clear();
        inst.routers.clear();
        inst.handlers.length = 0;
        const reg = this.deps.historyRegistry();
        for (const id of inst.history) { try { if (reg) reg.unregister(id); } catch (err) { /* the registry is njsPC's */ } }
        inst.history.length = 0;
        for (const off of inst.regListeners) { try { off(); } catch (err) { /* nothing to do */ } }
        inst.regListeners.length = 0;
        this.registry.withdraw(this.deps.name);
    }
    // Stops the running instance: its stop() (bounded), then everything it registered. Resolves true when it stopped cleanly.
    public async unload(reason: string): Promise<boolean> {
        const inst = this.inst;
        if (!inst) return true;
        let clean = true;
        try { await withTimeout(Promise.resolve().then(() => inst.mod.stop(reason)), (this.deps.timeouts && this.deps.timeouts.stopMs) || STOP_TIMEOUT_MS, 'stop did not finish'); }
        catch (err) { clean = false; this.lastError = `${new Date().toISOString()} stop: ${err && err.message}`; this.deps.logger.warn(`${this.deps.name}: stop: ${err && err.message}`); }
        this.inst = undefined;
        this.release(inst);
        this.deps.logger.info(`${this.deps.name} stopped (${reason}).`);
        return clean;
    }
    // Requires a bundle file fresh. Node keeps a module in require.cache and in the requiring module's children, either of which would keep every
    // old build alive after a reload: both are dropped.
    private requireFresh(js: string): PluginModule {
        const full = require.resolve(js);
        delete require.cache[full];
        const mod = require(full);
        const loaded = require.cache[full];
        delete require.cache[full];
        if (loaded && module.children) { const i = module.children.indexOf(loaded); if (i >= 0) module.children.splice(i, 1); }
        return mod;
    }
    private async startDir(which: 'current' | 'prev', force: boolean): Promise<void> {
        const c = this.check(this.dir(which), force);
        if (c.ok === false) throw new Error(c.error);
        const mod = this.requireFresh(c.js);
        await this.startModule(mod, which, c.sha256);
    }

    // At njsPC start-up: the current bundle (else the previous one), unless the plugin is turned off, has no bundle, or failed to start
    // START_FAIL_LIMIT times in a row. Never throws.
    public async loadAtStartup(): Promise<void> {
        this.watchEventLoop();
        const s = this.deps.settings() || {};
        if (s.enabled === false) { this.deps.logger.info(`${this.deps.name}: turned off in config.json (plugins.${this.deps.name}.enabled).`); return; }
        if (!fs.existsSync(this.dir('current')) && !fs.existsSync(this.dir('prev'))) return;
        const st = this.readState();
        if (st.startFailures >= START_FAIL_LIMIT) {
            this.disabled = `${st.startFailures} failed starts in a row (last: ${st.lastError || '?'})`;
            this.deps.logger.warn(`${this.deps.name}: not loaded: ${this.disabled}. Reload it to try again.`);
            return;
        }
        for (const which of ['current', 'prev'] as ('current' | 'prev')[]) {
            if (!fs.existsSync(this.dir(which))) continue;
            try { await this.startDir(which, false); this.writeState({ startFailures: 0 }); return; }
            catch (err) {
                const msg = `${which}: ${err && err.message}`;
                this.lastError = `${new Date().toISOString()} ${msg}`;
                this.deps.logger.error(`${this.deps.name}: could not start ${msg}`);
            }
        }
        const n = st.startFailures + 1;
        this.writeState({ startFailures: n, lastError: this.lastError });
    }

    // POST reload: 'incoming' (a new build: incoming becomes current, current becomes prev), 'prev' (roll back: they swap), or 'current' (start the
    // same build again). The new bundle is checked before the running one is touched; if the new one does not start, the one before is started again.
    public async reload(use: 'incoming' | 'prev' | 'current' = 'incoming', force: boolean = false): Promise<any> {
        if (this.reloading) return { ok: false, error: 'a reload is already running' };
        this.reloading = true;
        try {
            if (use !== 'current') {
                const c = this.check(this.dir(use), force);
                if (c.ok === false) return { ok: false, error: c.error, kept: this.inst ? this.inst.manifest.version : undefined };
            }
            else {
                const c = this.check(this.dir('current'), true);
                if (c.ok === false) return { ok: false, error: c.error };
            }
            const was = this.inst ? this.inst.manifest.version : undefined;
            if (this.inst) {
                const clean = await this.unload(`reload (${use})`);
                if (!clean) {
                    // its work did not end in time: it was released anyway (its API is dead), so it cannot act; the new one may start
                    this.deps.logger.warn(`${this.deps.name}: the old instance did not stop in time; it can no longer reach njsPC.`);
                }
            }
            const cur = this.dir('current'), prev = this.dir('prev'), inc = this.dir('incoming');
            if (use === 'incoming') {
                rmDir(prev);
                if (fs.existsSync(cur)) fs.renameSync(cur, prev);
                fs.renameSync(inc, cur);
            }
            else if (use === 'prev') {
                const tmp = path.join(this.deps.baseDir, '.swap');
                rmDir(tmp);
                if (fs.existsSync(cur)) fs.renameSync(cur, tmp);
                fs.renameSync(prev, cur);
                if (fs.existsSync(tmp)) fs.renameSync(tmp, prev);
            }
            this.disabled = undefined;
            this.failures = [];
            this.writeState({ startFailures: 0 });
            try {
                await this.startDir('current', force || use !== 'incoming');
                this.reloads++;
                return { ok: true, version: this.inst ? this.inst.manifest.version : undefined, was: was };
            }
            catch (err) {
                const msg = err && err.message;
                this.lastError = `${new Date().toISOString()} start: ${msg}`;
                this.deps.logger.error(`${this.deps.name}: the new build did not start: ${msg}`);
                if (use === 'incoming' && fs.existsSync(prev)) {
                    try { await this.startDir('prev', true); this.reloads++; return { ok: false, error: `did not start: ${msg}`, runningPrev: this.inst ? this.inst.manifest.version : undefined }; }
                    catch (err2) { return { ok: false, error: `did not start: ${msg}; the previous build did not start either: ${err2 && err2.message}` }; }
                }
                return { ok: false, error: `did not start: ${msg}` };
            }
        }
        finally { this.reloading = false; }
    }

    // The reload token check: a token must be set in config.json, and the request must carry it (header x-plugin-token).
    public tokenOk(given: any): { ok: boolean; error?: string } {
        const want = (this.deps.settings() || {}).token;
        if (typeof want !== 'string' || want.length < 12) return { ok: false, error: `set plugins.${this.deps.name}.token (12 characters or more) in config.json to allow reloads` };
        if (typeof given !== 'string' || given.length !== want.length) return { ok: false, error: 'wrong or missing x-plugin-token' };
        return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? { ok: true } : { ok: false, error: 'wrong or missing x-plugin-token' };
    }
}

interface BackupSpec { name: string; dropLinesWhere?: { field: string; equals: any } }
// The declared backup files as the host keeps them: valid names only, each once.
function normalizeSpecs(files: any[]): BackupSpec[] {
    const out: BackupSpec[] = [];
    for (const f of files || []) {
        const spec: BackupSpec = typeof f === 'string' ? { name: f } : (f && typeof f === 'object' ? { name: f.name } : undefined);
        if (!spec || !validFileName(spec.name) || out.some(x => x.name === spec.name)) continue;
        const d = f && typeof f === 'object' ? f.dropLinesWhere : undefined;
        if (d && typeof d.field === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(d.field)) spec.dropLinesWhere = { field: d.field, equals: d.equals };
        out.push(spec);
    }
    return out;
}
// A JSON-lines text without the lines whose `field` equals `equals` (a line that is not JSON is kept as it is).
export function dropLines(text: string, field: string, equals: any): string {
    const keep: string[] = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { const o = JSON.parse(line); if (o && typeof o === 'object' && o[field] === equals) continue; } catch (err) { /* kept */ }
        keep.push(line);
    }
    return keep.length ? keep.join('\n') + '\n' : '';
}
// A data file name a plugin may declare: a plain name in the data folder, no path.
function validFileName(n: any): boolean { return typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(n) && n.indexOf('..') < 0; }

function rmDir(dir: string) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* nothing there */ } }

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
    let h: NodeJS.Timeout;
    return Promise.race([p, new Promise<T>((_, reject) => { h = setTimeout(() => reject(new Error(msg)), ms); })]).finally(() => clearTimeout(h));
}

// An https GET returning parsed JSON. Every callback is host code with its own catch: nothing here can throw into njsPC.
export function httpsGetJson(url: string, opts: { timeoutMs: number; maxBytes?: number; userAgent?: string }): Promise<any> {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (err: any, v?: any) => { if (done) return; done = true; if (err) reject(err); else resolve(v); };
        try {
            if (!/^https:\/\//.test(url)) return finish(new Error('only https URLs'));
            const max = opts.maxBytes || 4 * 1024 * 1024;
            const req = https.get(url, { headers: { 'User-Agent': opts.userAgent || 'njsPC' } }, res => {
                try {
                    if (res.statusCode !== 200) { res.resume(); return finish(new Error(`HTTP ${res.statusCode}`)); }
                    let data = '', size = 0;
                    res.setEncoding('utf8');
                    res.on('data', (c: string) => { try { size += c.length; if (size > max) { req.destroy(new Error('the answer is too large')); return; } data += c; } catch (err) { finish(err); } });
                    res.on('end', () => { try { finish(undefined, JSON.parse(data)); } catch (err) { finish(err); } });
                    res.on('error', (err: any) => finish(err));
                }
                catch (err) { finish(err); }
            });
            req.setTimeout(opts.timeoutMs, () => { try { req.destroy(new Error('timed out')); } catch (err) { finish(err); } });
            req.on('error', (err: any) => finish(err));
        }
        catch (err) { finish(err); }
    });
}
