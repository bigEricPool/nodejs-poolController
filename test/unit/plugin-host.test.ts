// The plugin host (controller/plugins/PluginHost.ts): checking a bundle before touching the running plugin, starting and stopping, releasing
// everything a plugin registered, catching what a plugin throws (in routes, events, timers), the circuit breaker, the failed-start count across
// restarts, reload and rollback, and the reload token. Bundles are small files written here; the real Pool Assist bundle is checked at the end
// when it has been built (packages/pool-assist/dist).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { apiCompatible, FAIL_LIMIT, PluginHost, PluginHostDeps, START_FAIL_LIMIT } from '../../controller/plugins/PluginHost';
import type { HostApi, PluginModule } from '../../controller/plugins/HostApi';
// express is CommonJS: called as a function (a namespace import is not callable under the test runner)
const express = require('express');

let base: string, logs: string[], settings: any, advice: any, reg: Map<string, any>;
function deps(over: Partial<PluginHostDeps> = {}): PluginHostDeps {
    const log = (l: string) => (m: string) => { logs.push(`${l}: ${m}`); };
    return Object.assign({
        name: 'pool-assist', baseDir: path.join(base, 'plugins', 'pool-assist'), dataDir: path.join(base, 'data'),
        logger: { error: log('error'), warn: log('warn'), info: log('info'), verbose: log('verbose'), debug: log('debug') },
        hostVersion: 'test', settings: () => settings,
        njs: () => ({
            config: { autoSwg: () => ({ gallons: 12000, swgLbsPerDay: 1.47, shareCode: true }), chlorinator: () => undefined, firstChlorinatorId: () => 50, location: () => ({}), poolMathGallons: () => 12000 },
            data: { fcReadings: () => [{ ts: new Date(0), value: 9 }] } as any,
            shared: {} as any
        }),
        advice: { get: (k: string) => advice[k], set: (k: string, v: any) => { advice[k] = v; } },
        historyRegistry: () => ({ register: (s: any) => reg.set(s.id, s), unregister: (id: string) => reg.delete(id) }),
        newRouter: () => express.Router(),
        timeouts: { startMs: 300, stopMs: 300 }
    }, over);
}
// A bundle folder: the plugin's source as CommonJS, its manifest with the right sha256 unless told otherwise.
function writeBundle(which: string, src: string, mf: any = {}) {
    const dir = path.join(base, 'plugins', 'pool-assist', which);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pool-assist.js'), src);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'pool-assist.js'))).digest('hex');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(Object.assign({ name: 'pool-assist', version: mf.version || '1.0.0', apiVersion: '1.0', sha256: sha, tested: true }, mf)));
}
// A plugin's source: mounts a route that answers its version, listens to 'check', and does `extra` in start.
const pluginSrc = (version: string, extra: string = '', stopBody: string = '') => `
let api;
exports.manifest = { name: 'pool-assist', version: '${version}', apiVersion: '1.0' };
exports.start = async (a) => {
    api = a;
    const r = a.routes.router();
    r.get('/', (req, res) => res.status(200).send({ version: '${version}' }));
    r.get('/boom', (req, res) => { throw new Error('route boom'); });
    a.routes.mount('/state/autoSwg/bench', r);
    a.events.on('check', () => { global.__checks = (global.__checks || 0) + 1; });
    a.history.register({ id: 'swgBench', name: 'bench', kinds: () => [{ kind: 'x' }], series: () => ({}) });
    ${extra}
};
exports.stop = async () => { ${stopBody} };
exports.status = () => ({ version: '${version}' });
`;
// Calls a dispatcher like express would, and resolves with the status and body.
function call(host: PluginHost, url: string, method: string = 'GET'): Promise<{ code: number; body: any }> {
    return new Promise(resolve => {
        const app = express();
        app.use('/state/autoSwg/bench', host.dispatcher('/state/autoSwg/bench'));
        app.use('/state/conditions/derived', host.dispatcher('/state/conditions/derived'));
        app.use((err: any, req: any, res: any, next: any) => res.status(500).send({ error: err.message }));
        const srv = app.listen(0, () => {
            const port = (srv.address() as any).port;
            fetch(`http://127.0.0.1:${port}${url}`, { method: method }).then(async r => { const b = await r.json().catch(() => undefined); srv.close(); resolve({ code: r.status, body: b }); });
        });
    });
}

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-'));
    logs = []; settings = { token: 'abcdefghijklmnop' }; advice = {}; reg = new Map(); (global as any).__checks = 0;
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

describe('plugin host: versions and bundle checks', () => {
    it('accepts the same major and a lower or equal minor only', () => {
        expect(apiCompatible('1.0', '1.0')).toBe(true);
        expect(apiCompatible('1.0', '1.3')).toBe(true);
        expect(apiCompatible('1.4', '1.3')).toBe(false);
        expect(apiCompatible('2.0', '1.3')).toBe(false);
        expect(apiCompatible('x', '1.0')).toBe(false);
    });
    it('refuses a bundle whose sha256, API version or tested mark is wrong', () => {
        const host = new PluginHost(deps());
        writeBundle('incoming', pluginSrc('2'), { sha256: 'bad' });
        expect(host.check(path.join(base, 'plugins/pool-assist/incoming'))).toMatchObject({ ok: false, error: expect.stringContaining('sha256') });
        writeBundle('incoming', pluginSrc('2'), { apiVersion: '2.0' });
        expect(host.check(path.join(base, 'plugins/pool-assist/incoming'))).toMatchObject({ ok: false, error: expect.stringContaining('host API') });
        writeBundle('incoming', pluginSrc('2'), { tested: false });
        expect(host.check(path.join(base, 'plugins/pool-assist/incoming'))).toMatchObject({ ok: false, error: expect.stringContaining('tested') });
        expect(host.check(path.join(base, 'plugins/pool-assist/incoming'), true)).toMatchObject({ ok: true });
    });
});

describe('plugin host: API 1.3', () => {
    it('loads a bundle built for 1.2 (a lower minor)', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.2.0').replace("apiVersion: '1.0'", "apiVersion: '1.2'"), { apiVersion: '1.2' });
        await host.loadAtStartup();
        expect(host.loaded()).toBe(true);
        expect(await call(host, '/state/autoSwg/bench')).toEqual({ code: 200, body: { version: '1.2.0' } });
    });
    it('mounts the derived conditions routes, which answer GET only', async () => {
        const host = new PluginHost(deps());
        expect((await call(host, '/state/conditions/derived/hours')).code).toBe(503);
        expect((await call(host, '/state/conditions/derived/hours', 'POST')).code).toBe(405);
        writeBundle('current', pluginSrc('1.3.0', `const d = a.routes.router(); d.get('/hours', (req, res) => res.status(200).send({ hours: [] })); d.post('/hours', (req, res) => res.status(200).send({ wrote: true })); a.routes.mount('/state/conditions/derived', d);`), { apiVersion: '1.3' });
        await host.loadAtStartup();
        expect(host.loaded()).toBe(true);
        expect(await call(host, '/state/conditions/derived/hours')).toEqual({ code: 200, body: { hours: [] } });
        expect(await call(host, '/state/conditions/derived/hours', 'POST')).toEqual({ code: 405, body: { error: '/state/conditions/derived answers GET only.' } });
        expect((await call(host, '/state/conditions/derived/hours', 'DELETE')).code).toBe(405);
        // the bench prefix still takes any method
        expect((await call(host, '/state/autoSwg/bench')).code).toBe(200);
    });
    it('refuses a mount at any other prefix: the plugin does not start', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.3.0', `a.routes.mount('/state/chlorinator', a.routes.router());`), { apiVersion: '1.3' });
        await host.loadAtStartup();
        expect(host.loaded()).toBe(false);
        expect(host.status().lastError).toMatch(/may not mount routes at \/state\/chlorinator/);
    });
});

describe('plugin host: start, routes, stop', () => {
    it('answers 503 until a plugin is loaded, then sends its routes to it', async () => {
        const host = new PluginHost(deps());
        expect((await call(host, '/state/autoSwg/bench')).code).toBe(503);
        writeBundle('current', pluginSrc('1.0.0'));
        await host.loadAtStartup();
        expect(host.loaded()).toBe(true);
        expect(await call(host, '/state/autoSwg/bench')).toEqual({ code: 200, body: { version: '1.0.0' } });
        host.emit('check');
        expect((global as any).__checks).toBe(1);
        expect(reg.has('swgBench')).toBe(true);
        await host.unload('test');
        expect((await call(host, '/state/autoSwg/bench')).code).toBe(503);
        host.emit('check');
        expect((global as any).__checks).toBe(1);
        expect(reg.has('swgBench')).toBe(false);
    });
    it('a plugin that throws in start is not loaded, and what it registered is released', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0', `throw new Error('start boom');`));
        await host.loadAtStartup();
        expect(host.loaded()).toBe(false);
        expect(reg.has('swgBench')).toBe(false);
        expect(host.status().lastError).toMatch(/start boom/);
    });
    it('a start that never finishes times out', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0', `await new Promise(() => {});`));
        await host.loadAtStartup();
        expect(host.loaded()).toBe(false);
        expect(host.status().lastError).toMatch(/start did not finish/);
    });
    it('a stop that never finishes still releases the plugin, and its API is dead after', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0', `global.__api = a;`, `await new Promise(() => {});`));
        await host.loadAtStartup();
        const api: HostApi = (global as any).__api;
        expect(api.data.fcReadings()).toHaveLength(1);
        expect(await host.unload('test')).toBe(false);
        expect(host.loaded()).toBe(false);
        expect(() => api.data.fcReadings()).toThrow(/stopped/);
        expect(() => api.dataDir).toThrow(/stopped/);
        expect(() => api.publish.advice('cya', { x: 1 })).toThrow(/stopped/);
        expect(advice.cya).toBeUndefined();
    });
});

describe('plugin host: failures inside the plugin', () => {
    it('catches a throw in a timer callback and in a route, and counts them', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0', `a.timers.setTimeout(() => { throw new Error('timer boom'); }, 5);`));
        await host.loadAtStartup();
        await new Promise(r => setTimeout(r, 30));
        expect(logs.some(l => /timer boom/.test(l))).toBe(true);
        const r = await call(host, '/state/autoSwg/bench/boom');
        expect(r.code).toBe(500);
        expect(host.status().failuresLast10Min).toBe(2);
        expect(host.loaded()).toBe(true);
    });
    it('stops the plugin after FAIL_LIMIT failures, until a reload', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0', `a.events.on('readings', () => { throw new Error('readings boom'); });`));
        await host.loadAtStartup();
        for (let i = 0; i < FAIL_LIMIT; i++) host.emit('readings');
        await new Promise(r => setTimeout(r, 20));
        expect(host.loaded()).toBe(false);
        expect(host.status().disabled).toMatch(/failures/);
        const r = await host.reload('current');
        expect(r.ok).toBe(true);
        expect(host.loaded()).toBe(true);
        expect(host.status().disabled).toBeUndefined();
    });
    it('after START_FAIL_LIMIT failed starts in a row (across restarts) it is not loaded at start-up', async () => {
        writeBundle('current', pluginSrc('1.0.0', `throw new Error('start boom');`));
        for (let i = 0; i < START_FAIL_LIMIT; i++) await new PluginHost(deps()).loadAtStartup();
        logs = [];
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.1'));
        await host.loadAtStartup();
        expect(host.loaded()).toBe(false);
        expect(logs.some(l => /failed starts in a row/.test(l))).toBe(true);
        expect((await host.reload('current')).ok).toBe(true);
        expect(host.loaded()).toBe(true);
    });
    it('a plugin that is turned off in config.json is not loaded', async () => {
        settings = { enabled: false };
        writeBundle('current', pluginSrc('1.0.0'));
        const host = new PluginHost(deps());
        await host.loadAtStartup();
        expect(host.loaded()).toBe(false);
    });
});

describe('plugin host: reload and rollback', () => {
    it('incoming becomes current and current becomes prev; rollback swaps them back', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0'));
        await host.loadAtStartup();
        writeBundle('incoming', pluginSrc('1.1.0'));
        expect(await host.reload('incoming')).toMatchObject({ ok: true, version: '1.1.0', was: '1.0.0' });
        expect((await call(host, '/state/autoSwg/bench')).body).toEqual({ version: '1.1.0' });
        expect(fs.existsSync(path.join(base, 'plugins/pool-assist/incoming'))).toBe(false);
        expect(await host.reload('prev')).toMatchObject({ ok: true, version: '1.0.0' });
        expect((await call(host, '/state/autoSwg/bench')).body).toEqual({ version: '1.0.0' });
        expect(await host.reload('prev')).toMatchObject({ ok: true, version: '1.1.0' });
    });
    it('a bad incoming bundle is refused before the running plugin is touched', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0'));
        await host.loadAtStartup();
        writeBundle('incoming', pluginSrc('1.1.0'), { sha256: 'bad' });
        expect(await host.reload('incoming')).toMatchObject({ ok: false, kept: '1.0.0' });
        expect((await call(host, '/state/autoSwg/bench')).body).toEqual({ version: '1.0.0' });
    });
    it('an incoming build that does not start is rolled back to the one before', async () => {
        const host = new PluginHost(deps());
        writeBundle('current', pluginSrc('1.0.0'));
        await host.loadAtStartup();
        writeBundle('incoming', pluginSrc('1.1.0', `throw new Error('new build boom');`));
        const r = await host.reload('incoming');
        expect(r).toMatchObject({ ok: false, runningPrev: '1.0.0' });
        expect(r.error).toMatch(/new build boom/);
        expect((await call(host, '/state/autoSwg/bench')).body).toEqual({ version: '1.0.0' });
    });
    it('needs a token of 12 characters or more, and the right one', () => {
        settings = {};
        expect(new PluginHost(deps()).tokenOk('anything').ok).toBe(false);
        settings = { token: 'short' };
        expect(new PluginHost(deps()).tokenOk('short').ok).toBe(false);
        settings = { token: 'abcdefghijklmnop' };
        const host = new PluginHost(deps());
        expect(host.tokenOk('abcdefghijklmnoX').ok).toBe(false);
        expect(host.tokenOk(undefined).ok).toBe(false);
        expect(host.tokenOk('abcdefghijklmnop').ok).toBe(true);
    });
});

describe('plugin host: backup and restore of the declared files', () => {
    const src = pluginSrc('1.0.0', `a.backup.declareFiles(['autoSwgBench.json', 'waterLog.json', '../poolConfig.json']);`);
    it('reads the declared files for a backup, and remembers the list while the plugin is not loaded', async () => {
        fs.mkdirSync(path.join(base, 'data'), { recursive: true });
        fs.writeFileSync(path.join(base, 'data', 'autoSwgBench.json'), '{"enabled":true}');
        writeBundle('current', src);
        const host = new PluginHost(deps());
        await host.loadAtStartup();
        expect(host.backupFiles()).toEqual(['autoSwgBench.json', 'waterLog.json']);
        expect(host.readBackupFiles()).toEqual([{ name: 'autoSwgBench.json', text: '{"enabled":true}' }]);
        await host.unload('test');
        const later = new PluginHost(deps());
        expect(later.backupFiles()).toEqual(['autoSwgBench.json', 'waterLog.json']);
    });
    it('leaves out the JSON lines a file was declared without (replay rows)', async () => {
        fs.mkdirSync(path.join(base, 'data'), { recursive: true });
        fs.writeFileSync(path.join(base, 'data', 'scores.jsonl'), '{"t":1,"replay":true}\n{"t":2}\nnot json\n{"t":3,"replay":false}\n');
        writeBundle('current', pluginSrc('1.0.0', `a.backup.declareFiles([{ name: 'scores.jsonl', dropLinesWhere: { field: 'replay', equals: true } }, 'scores.jsonl']);`));
        const host = new PluginHost(deps());
        await host.loadAtStartup();
        expect(host.backupFiles()).toEqual(['scores.jsonl']);
        expect(host.readBackupFiles()).toEqual([{ name: 'scores.jsonl', text: '{"t":2}\nnot json\n{"t":3,"replay":false}\n' }]);
    });
    it('restores only declared files, with the plugin stopped and started again', async () => {
        writeBundle('current', src);
        const host = new PluginHost(deps());
        await host.loadAtStartup();
        fs.writeFileSync(path.join(base, 'data', 'poolConfig.json'), 'KEEP');
        const r = await host.restoreFiles([{ name: 'waterLog.json', text: '[1]' }, { name: 'poolConfig.json', text: 'OVERWRITTEN' }]);
        expect(r.restored).toEqual(['waterLog.json']);
        expect(r.errors.join(' ')).toMatch(/poolConfig.json: not a file this plugin declared/);
        expect(fs.readFileSync(path.join(base, 'data', 'waterLog.json'), 'utf8')).toBe('[1]');
        expect(fs.readFileSync(path.join(base, 'data', 'poolConfig.json'), 'utf8')).toBe('KEEP');
        expect(host.loaded()).toBe(true);
        expect(host.status().reloads).toBe(1);
    });
});

// The real bundle, when it has been built: it loads through the host's checks (forced: a dev build is not marked tested) and starts.
const real = path.join(__dirname, '../../packages/pool-assist/dist');
describe.skipIf(!fs.existsSync(path.join(real, 'pool-assist.js')))('plugin host: the Pool Assist bundle', () => {
    it('passes the checks, starts, mounts its routes and stops', async () => {
        const dir = path.join(base, 'plugins', 'pool-assist', 'current');
        fs.mkdirSync(dir, { recursive: true });
        for (const f of ['pool-assist.js', 'manifest.json']) fs.copyFileSync(path.join(real, f), path.join(dir, f));
        const host = new PluginHost(deps({ timeouts: { startMs: 5000, stopMs: 5000 } }));
        expect(host.check(dir, true)).toMatchObject({ ok: true });
        const mod: PluginModule = require(path.join(dir, 'pool-assist.js'));
        await host.startModule(mod, 'current');
        expect(host.status().routes).toEqual(['/state/autoSwg/bench', '/config/autoSwg/bench']);
        expect(host.backupFiles()).toEqual(['autoSwgBench.json', 'waterLog.json', 'autoSwgBenchCya.jsonl', 'autoSwgBenchForecast.jsonl', 'autoSwgBenchFc.jsonl',
            'autoSwgBenchChem.jsonl', 'autoSwgBenchScores.jsonl', 'autoSwgBenchFits.jsonl', 'autoSwgBenchChemScores.jsonl']);
        expect(reg.has('swgBench')).toBe(true);
        expect(await host.unload('test')).toBe(true);
        expect(host.status().timers).toBe(0);
    });
});

// 2026-12-06: "restart advised" showed after every replay and reload, whose working memory is given back within minutes. It now needs the heap's lowest
// point over the last 10 minutes to stay 40 MB above the first load.
describe('plugin host: restart advised only when the memory stays up', () => {
    const MB = 1048576, M = 60000;
    const host = () => { const h: any = new PluginHost(deps()); h.heapAtFirstLoad = 50 * MB; h.heapSettled = 50 * MB; h.reloads = 1; return h; };
    it('not for a spike that comes back down', () => {
        const h = host(), t0 = 1e12;
        for (let i = 0; i <= 10; i++) h.sampleHeap(t0 + i * M, (i === 5 ? 120 : 60) * MB);
        const n = h.heapNote(t0 + 10 * M, 60 * MB);
        expect(n.grownMb).toBe(10);
        expect(n.restartAdvised).toBe(false);
    });
    it('not until the samples cover 10 minutes, even when high', () => {
        const h = host(), t0 = 1e12;
        for (let i = 0; i <= 3; i++) h.sampleHeap(t0 + i * M, 120 * MB);
        expect(h.heapNote(t0 + 3 * M, 120 * MB).restartAdvised).toBe(false);
    });
    it('when even the lowest point of the last 10 minutes is 40 MB up', () => {
        const h = host(), t0 = 1e12;
        for (let i = 0; i <= 10; i++) h.sampleHeap(t0 + i * M, (95 + (i % 3) * 10) * MB);
        const n = h.heapNote(t0 + 10 * M, 100 * MB);
        expect(n.keptMb).toBe(45);
        expect(n.restartAdvised).toBe(true);
    });
    // 2026-12-07: the bench reads its row files into memory in the background after a start (some 40 MB); against the heap at the first load that
    // looked like a leak. The starting point is now where the heap settles, its lowest point in the second 10 minutes after the first load.
    it('measures from where the heap settles after the first load, not from the first load itself', () => {
        const h: any = new PluginHost(deps()), t0 = 1e12;
        h.heapAtFirstLoad = 50 * MB; h.firstLoadAt = t0; h.reloads = 1;
        for (let i = 0; i <= 10; i++) h.sampleHeap(t0 + i * M, (i < 2 ? 50 : 95) * MB);   // the files read in: 50 to 95 MB
        expect(h.heapNote(t0 + 10 * M, 95 * MB).restartAdvised).toBe(false);          // not settled yet: nothing to compare with
        for (let i = 11; i <= 20; i++) h.sampleHeap(t0 + i * M, (i % 2 ? 98 : 93) * MB);
        expect(h.heapSettled).toBe(93 * MB);
        for (let i = 21; i <= 31; i++) h.sampleHeap(t0 + i * M, 100 * MB);
        const ok = h.heapNote(t0 + 31 * M, 100 * MB);
        expect(ok.keptMb).toBe(7);
        expect(ok.restartAdvised).toBe(false);
        for (let i = 32; i <= 42; i++) h.sampleHeap(t0 + i * M, 140 * MB);
        expect(h.heapNote(t0 + 42 * M, 140 * MB).restartAdvised).toBe(true);
    });
});
