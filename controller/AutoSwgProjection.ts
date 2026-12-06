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

// The projected FC points behind the FC line of the Water panel, kept in data/autoSwgProjection.jsonl next to poolConfig.json, one JSON line per point,
// for 48 months (the length of the PoolMath archive). A point is the FC the calculation expected at a moment it mattered:
//   after    the projected FC a calculation gave when its result was applied (a check, a refresh, a refresh and apply). `run` is that apply's id (its time
//            in ms), `tf` and `td` the target FC and deadline (ms) it aimed at, so the planned path can be drawn out to the deadline.
//   before   the FC the PREVIOUS run expected at the time of the next apply, from only what it knew (the FC readings up to its time), so the step between
//            `before` and `after` at the same time is what the refresh changed. `run` is the previous run's id.
//   reading  the FC the previous run expected at the time of an FC test, so the test and the projection can be compared. `run` is the run that was current.
//   hourly   the FC the run in force expected at the top of each hour, so the line between applies is drawn hour by hour. `run` is that run.
//   lead     for a run that came from a NEW FC test (the reading it used is newer than the one the run before it used): the FC that run expects from the time of
//            the test up to its own apply, so its line starts at the test and not at the check that read it. The first lead point is the test itself, the rest
//            are that run's projection at the top of each hour in between (the reading carried forward by its own rules). `run` is that run.
// Points of one run, joined in time order, are that run's line: its `lead` points, its `after`, then its `hourly` and `reading` points, then the `before` of the
// apply that replaced it. Where a run has lead points, the run before it ends at the test (read() drops that run's later points): the test replaced it there.
// The points are worked out from the history of applies (data/autoSwgHistory.jsonl), the PoolMath archive and the PoolMath page the last calculation read,
// so nothing here contacts PoolMath. The work is done in the background after a calculation or an apply, a little at a time (updateProjectionPoints), and
// changes no calculation.
//
// The cycle count. From the first line of the chlorinator's power log, a calculation counts what the cell made from its cycles (AutoSwgCycleCount.ts), not
// % x run window. Points from that time on are worked out that way and carry v = COUNT_VERSION. A point from that time on without it was worked out the
// old way (before the count, or from an apply record of a calculation made before it), so it is dropped once and worked out again. That includes the `after`
// points: from the log's first line, an apply's `after` is calculated (at the apply's time, from what was known then) instead of taken from its record, so
// the line has no step where the record's old basis meets the recalculated points. Records made before the count do not hold the chlorinator's cycle
// settings, so their calculations take the current ones (cfg.chlorCycle). Before the power log nothing changes: the logging is not detailed enough there.

import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger/Logger';
import { cachedPageHtml, computeRecommendation } from './AutoSwgService';
import { readAutoSwgHistory, toLocalSwgEntries } from './AutoSwgHistory';
import { readPowerEvents } from './AutoSwgCycleCount';
import { archivedChlorineAdditions, archivedCyaReadings, archivedFcReadings, archivedSwgEvents, archivedWaterTemps } from './PoolMathArchive';
import { capabilities, CapabilityRegistry } from './plugins/Registry';
import { parseModelRef } from './SwgAssistEstimator';

const KEEP_MONTHS = 48;
const PRUNE_EVERY_MS = 24 * 3600000;
const LOOKBACK_DAYS = 45;              // how far back the points that need a calculation are filled in
const HTML_MAX_AGE_MS = 24 * 3600000;  // the cached PoolMath page is used for the calculations while it is no older than this
const THIN_AFTER_DAYS = 45;            // see read
const PAUSE_MS = 40;                   // between two calculations, so the rest of njsPC (the serial ports above all) is never kept waiting
const HOURLY_DAYS = 7;                 // how far back the hourly points are filled in the first time; after that one is added every hour
const MAX_TASKS = 400;

export type ProjectionKind = 'after' | 'before' | 'reading' | 'hourly' | 'lead';
export interface ProjectionPoint { t: number; fc: number; kind: ProjectionKind; run: number; tf?: number; td?: number; v?: number; }
export const COUNT_VERSION = 1;   // v of a point worked out with the cycle count (see the header)
export interface ChlorCycle { id?: number; cycleHours: number; restartsOnPower: boolean; burstFirst: boolean; }

// The points to work out again with the cycle count: from `since` (the power log's first line) on, without v = COUNT_VERSION. A `lead` point at a test
// time (`testTimes`) is the test itself, not a calculation, and stays.
export function staleForRecount(points: ProjectionPoint[], since: number, testTimes: Set<number>): ProjectionPoint[] {
    if (!isFinite(since)) return [];
    return points.filter(p => p.t >= since && p.v !== COUNT_VERSION && !(p.kind === 'lead' && testTimes.has(p.t)));
}

// A record's inputs for a replay: a record made before the cycle count has no chlorCycle, so it takes the chlorinator's current settings.
export function withChlorCycle(inputs: any, cyc: ChlorCycle | undefined): any {
    return cyc && inputs && !inputs.chlorCycle ? Object.assign({}, inputs, { chlorCycle: cyc }) : inputs;
}
const KIND_ORDER = { before: 0, hourly: 1, lead: 1, reading: 2, after: 3 };
const LEAD_MAX_MS = HOURLY_DAYS * 86400000;   // a test further back than this from the check that read it is not led in (the line starts at the check, as before)

// Where a run came from a new test: its reading, the FC of that test, and the hours between the test and its apply. `record` is the run's apply record.
export interface LeadWindow { run: number; readingT: number; value: number; hours: number[]; record: any; }
// The runs (oldest first, see runRecords) whose reading is newer than the previous run's reading and older than their own apply, from `fromMs` on.
export function leadWindows(runs: any[], fromMs: number): LeadWindow[] {
    const out: LeadWindow[] = [];
    for (let i = 1; i < runs.length; i++) {
        const prev = runs[i - 1], next = runs[i];
        const t = idOf(next);
        const reading = next.outputs && next.outputs.mostRecentFc, prevReading = prev.outputs && prev.outputs.mostRecentFc;
        if (!reading || !prevReading) continue;
        const r = new Date(reading.ts).getTime(), pr = new Date(prevReading.ts).getTime();
        if (!isFinite(r) || !isFinite(pr) || typeof reading.value !== 'number' || !isFinite(reading.value)) continue;
        if (r <= pr || r >= t || t < fromMs || t - r > LEAD_MAX_MS) continue;
        const hours: number[] = [];
        for (let h = Math.ceil(r / 3600000) * 3600000; h < t; h += 3600000) if (h > r) hours.push(h);
        out.push({ run: t, readingT: r, value: reading.value, hours: hours, record: next });
    }
    return out;
}

// The test replaced the run in force at its time: that run's points after the test are left out (its line ends at the test, where its `reading` point is,
// so the miss shows), and the new run's line starts there. Points of a run that has no later run with lead points are all kept.
export function clipSuperseded(points: ProjectionPoint[]): ProjectionPoint[] {
    const starts = new Map<number, number>();
    for (const p of points) if (p.kind === 'lead') { const s = starts.get(p.run); if (typeof s === 'undefined' || p.t < s) starts.set(p.run, p.t); }
    if (starts.size === 0) return points;
    const runs = Array.from(starts.keys()).sort((a, b) => a - b);
    return points.filter(p => {
        if (p.kind === 'lead') return true;
        let lo = 0, hi = runs.length;                    // the first lead run after this point's run
        while (lo < hi) { const mid = (lo + hi) >> 1; if (runs[mid] > p.run) hi = mid; else lo = mid + 1; }
        return lo >= runs.length || p.t <= (starts.get(runs[lo]) as number);
    });
}

function keyOf(kind: string, t: number, run: number): string { return kind === 'after' ? `after|${run}` : `${kind}|${t}`; }

class ProjectionLog {
    private points: ProjectionPoint[] | undefined;
    private keys: Set<string> | undefined;
    private lastPrune = 0;
    private file(): string { return path.join(process.cwd(), 'data', 'autoSwgProjection.jsonl'); }
    private load() {
        if (this.points) return;
        const points: ProjectionPoint[] = [];
        try {
            const text = fs.readFileSync(this.file(), 'utf8');
            for (const line of text.split('\n')) {
                if (!line.trim()) continue;
                try {
                    const p = JSON.parse(line);
                    if (p && typeof p.t === 'number' && typeof p.fc === 'number' && typeof p.run === 'number' && typeof KIND_ORDER[p.kind] === 'number') points.push(p);
                }
                catch (err) { /* a line cut short by a power loss */ }
            }
        }
        catch (err) {
            if (err && err.code !== 'ENOENT') logger.warn(`SWG Assist: could not read ${this.file()}: ${err.message}`);
        }
        this.points = points;
        this.keys = new Set(points.map(p => keyOf(p.kind, p.t, p.run)));
    }
    public has(kind: ProjectionKind, t: number, run: number): boolean {
        this.load();
        return this.keys.has(keyOf(kind, t, run));
    }
    // Appends the points that are not there yet, in one write.
    public add(list: ProjectionPoint[]) {
        this.load();
        const fresh = list.filter(p => !this.keys.has(keyOf(p.kind, p.t, p.run)));
        if (fresh.length === 0) return;
        const file = this.file();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, fresh.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
        for (const p of fresh) { this.points.push(p); this.keys.add(keyOf(p.kind, p.t, p.run)); }
        this.prune();
    }
    // Drops the given points (see staleForRecount), so they are worked out again; the file is rewritten through a temporary file.
    public drop(list: ProjectionPoint[]) {
        this.load();
        if (list.length === 0) return;
        const gone = new Set(list);
        const kept = this.points.filter(p => !gone.has(p));
        const file = this.file();
        const tmp = `${file}.tmp`;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, kept.map(p => JSON.stringify(p)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
        fs.renameSync(tmp, file);
        this.points = kept;
        this.keys = new Set(kept.map(p => keyOf(p.kind, p.t, p.run)));
    }
    public all(): ProjectionPoint[] { this.load(); return this.points; }
    // Once a day, drops what is older than KEEP_MONTHS (the file is rewritten through a temporary file only when something is dropped).
    private prune() {
        const now = Date.now();
        if (now - this.lastPrune < PRUNE_EVERY_MS) return;
        this.lastPrune = now;
        const cutoff = new Date(now);
        cutoff.setMonth(cutoff.getMonth() - KEEP_MONTHS);
        const kept = this.points.filter(p => p.t >= cutoff.getTime());
        if (kept.length === this.points.length) return;
        const file = this.file();
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, kept.map(p => JSON.stringify(p)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
        fs.renameSync(tmp, file);
        this.points = kept;
        this.keys = new Set(kept.map(p => keyOf(p.kind, p.t, p.run)));
    }
    // The points of the last `days` days, oldest first; at one time a `before` comes first, then an `hourly`, a `reading` and an `after`. Over more than
    // THIN_AFTER_DAYS days only every sixth hourly point is returned, so a year does not send thousands of them.
    public read(days: number): ProjectionPoint[] {
        this.load();
        const from = Date.now() - days * 86400000;
        const thin = days > THIN_AFTER_DAYS;
        return clipSuperseded(this.points).filter(p => p.t >= from && (!thin || p.kind !== 'hourly' || Math.round(p.t / 3600000) % 6 === 0)).sort((a, b) => (a.t - b.t) || (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]));
    }
}
export const projectionLog = new ProjectionLog();

const round2 = (v: number): number => Math.round(v * 100) / 100;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const idOf = (r: any): number => new Date(r.appliedAt).getTime();
const failed = new Set<string>();   // calculations that could not be made (too little history before that moment): not tried again until njsPC restarts
let busy = false;
let again = false;   // a call came in while a run was going: it goes once more when that one is done, so a new apply is not left until the next calculation

// The applies that carry a calculation: an applied recommendation with the parameters it used, the FC it projected and the reading it was based on.
// (The steps to the maintenance % carry none of that.)
function runRecords(records: any[]): any[] {
    return records.filter(r => r && r.source === 'auto' && typeof r.appliedAt === 'string' && !isNaN(idOf(r)) && r.inputs && r.outputs
        && typeof r.outputs.projectedCurrentFc === 'number' && r.outputs.mostRecentFc && typeof r.outputs.mostRecentFc.ts === 'string')
        .sort((a, b) => idOf(a) - idOf(b));
}

// Brings the points up to date: the `after` of every apply (no calculation), then, for the last LOOKBACK_DAYS days, the `before` of every apply and a `reading`
// for every FC test that has none yet, and an `hourly` for every hour of the last HOURLY_DAYS days that has none. It is safe to call as often as you like (a
// call during a run makes the run go once more when it is done), and it never throws. Resolves true when it got as far as the calculations (false when a run
// was going, or the PoolMath page has not been read since njsPC started). `cfg` is the share code and pool name of the SWG Assist settings (this module does
// not read the equipment configuration itself).
export async function updateProjectionPoints(cfg: { shareCode: string; poolName?: string; chlorCycle?: ChlorCycle }): Promise<boolean> {
    if (busy) { again = true; return false; }
    busy = true;
    try {
        const history = readAutoSwgHistory();
        const runs = runRecords(history);
        // The cycle count (see the header): from the power log's first line on, points are calculated with it.
        const cyc = cfg.chlorCycle && cfg.chlorCycle.cycleHours > 0 ? cfg.chlorCycle : undefined;
        const powerEvents = cyc ? readPowerEvents(typeof cyc.id === 'number' && cyc.id >= 0 ? cyc.id : undefined) : [];
        const since = powerEvents.length ? powerEvents[0].t : Infinity;
        const v = isFinite(since) ? COUNT_VERSION : undefined;
        const stamp = (p: ProjectionPoint): ProjectionPoint => (v && p.t >= since ? Object.assign(p, { v }) : p);
        const afterOf = (r: any, fc: number): ProjectionPoint => {
            const id = idOf(r);
            const point: ProjectionPoint = { t: id, fc: round2(fc), kind: 'after', run: id };
            if (typeof r.targetFc === 'number') point.tf = r.targetFc;
            const td = r.targetDate ? new Date(r.targetDate).getTime() : NaN;
            if (isFinite(td)) point.td = td;
            return point;
        };
        const from = Date.now() - LOOKBACK_DAYS * 86400000;
        const leads = leadWindows(runs, from);
        const stale = staleForRecount(projectionLog.all(), since, new Set(leads.map(w => w.readingT)));
        if (stale.length) {
            projectionLog.drop(stale);
            logger.info(`SWG Assist: ${stale.length} projected FC point${stale.length === 1 ? '' : 's'} since ${new Date(since).toISOString()} will be worked out again with the cycle count.`);
        }
        // The `after` of every apply before the power log, from its record (no calculation); from the log on they are calculated below.
        projectionLog.add(runs.filter(r => !(idOf(r) >= since)).map(r => afterOf(r, r.outputs.projectedCurrentFc)));
        // The tests that started a run: the test itself is the first point of that run's line (no calculation).
        projectionLog.add(leads.map(w => stamp({ t: w.readingT, fc: round2(w.value), kind: 'lead' as ProjectionKind, run: w.run })));
        if (!cfg.shareCode) return false;
        const base = { shareCode: cfg.shareCode, poolName: cfg.poolName || undefined, inFlight: undefined as any };
        const tasks: { kind: ProjectionKind; t: number; run: number; params: any; record?: any; runRecord?: any }[] = [];
        // The `after` of every apply from the power log on: calculated at the apply's time from what was known then.
        for (const r of runs) {
            const id = idOf(r);
            if (!(id >= since) || projectionLog.has('after', id, id) || failed.has(keyOf('after', id, id))) continue;
            tasks.push({ kind: 'after', t: id, run: id, params: Object.assign({}, withChlorCycle(r.inputs, cyc), base, { asOf: new Date(id) }), record: r, runRecord: r });
        }
        // What the previous run expected at the time of each apply, from only the readings it had.
        for (let i = 1; i < runs.length; i++) {
            const prev = runs[i - 1], next = runs[i];
            const t = idOf(next), run = idOf(prev);
            if (t < from || projectionLog.has('before', t, run) || failed.has(keyOf('before', t, run))) continue;
            const readingAt = new Date(prev.outputs.mostRecentFc.ts);
            if (isNaN(readingAt.getTime())) continue;
            tasks.push({ kind: 'before', t: t, run: run, params: Object.assign({}, withChlorCycle(next.inputs, cyc), base, { asOf: new Date(t), dataAsOf: readingAt }), runRecord: prev });
        }
        // What the run in force expected at the time of each FC test (from the readings before it).
        for (const reading of archivedFcReadings()) {
            const t = reading.ts.getTime();
            if (t < from) continue;
            let current: any;
            for (const r of runs) { if (idOf(r) <= t) current = r; else break; }
            if (!current) continue;
            const run = idOf(current);
            if (projectionLog.has('reading', t, run) || failed.has(keyOf('reading', t, run))) continue;
            tasks.push({ kind: 'reading', t: t, run: run, params: Object.assign({}, withChlorCycle(current.inputs, cyc), base, { asOf: new Date(t - 60000) }), runRecord: current });
        }
        // What the run in force expected at the top of each hour: the last HOURLY_DAYS days, and every hour from the power log's first line on (the
        // hours the cycle count covers, no further back than LOOKBACK_DAYS; once they are there this costs only the look-ups).
        const lastHour = Math.floor(Date.now() / 3600000) * 3600000;
        const firstRun = runs.length ? idOf(runs[0]) : Infinity;
        for (let t = Math.max(Math.ceil(Math.min(Date.now() - HOURLY_DAYS * 86400000, Math.max(since, from)) / 3600000) * 3600000, Math.ceil(firstRun / 3600000) * 3600000); t <= lastHour; t += 3600000) {
            let current: any;
            for (const r of runs) { if (idOf(r) <= t) current = r; else break; }
            if (!current) continue;
            const run = idOf(current);
            if (projectionLog.has('hourly', t, run) || failed.has(keyOf('hourly', t, run))) continue;
            const readingAt = new Date(current.outputs.mostRecentFc.ts);
            if (isNaN(readingAt.getTime())) continue;
            tasks.push({ kind: 'hourly', t: t, run: run, params: Object.assign({}, withChlorCycle(current.inputs, cyc), base, { asOf: new Date(t), dataAsOf: readingAt }), runRecord: current });
        }
        // What a run that came from a new test expected at the top of each hour between the test and its apply, from only what it knew (as for the hourly points).
        for (const w of leads) {
            const readingAt = new Date(w.readingT);
            for (const t of w.hours) {
                if (projectionLog.has('lead', t, w.run) || failed.has(keyOf('lead', t, w.run))) continue;
                tasks.push({ kind: 'lead', t: t, run: w.run, params: Object.assign({}, withChlorCycle(w.record.inputs, cyc), base, { asOf: new Date(t), dataAsOf: readingAt }), runRecord: w.record });
            }
        }
        if (tasks.length === 0) return true;
        // A run an active model drove (its record's drivenBy, SwgAssistEstimator.ts) is that model's line, not the built-in calculation's: its points come
        // from the model (modelPoints), and its `after` is the record's FC (the model's FC now at the apply).
        const driven = tasks.filter(x => drivenOf(x.runRecord));
        if (driven.length) {
            const made = await modelPoints(driven, stamp, afterOf);
            if (made > 0) logger.verbose(`SWG Assist: ${made} projected FC point${made === 1 ? '' : 's'} added from the active model.`);
        }
        tasks.splice(0, tasks.length, ...tasks.filter(x => !drivenOf(x.runRecord)));
        if (tasks.length === 0) return true;
        // the built-in calculation's points need the PoolMath page the last calculation read (the model's do not)
        const html = cachedPageHtml(HTML_MAX_AGE_MS);
        if (!html) return false;
        const local = toLocalSwgEntries(history);
        const archive = { fc: archivedFcReadings(), swg: archivedSwgEvents(), cya: archivedCyaReadings(), chlorine: archivedChlorineAdditions(), temp: archivedWaterTemps() };
        let made = 0;
        for (const task of tasks.slice(0, MAX_TASKS)) {
            try {
                const result = await computeRecommendation(task.params, html, local, undefined, archive);
                projectionLog.add([stamp(task.kind === 'after' ? afterOf(task.record, result.projectedCurrentFc) : { t: task.t, fc: round2(result.projectedCurrentFc), kind: task.kind, run: task.run })]);
                made++;
            }
            catch (err) {
                failed.add(keyOf(task.kind, task.t, task.run));
                // An apply's `after` that cannot be calculated again keeps its record's value (stamped, so it is not dropped again): the line still has its start.
                if (task.kind === 'after') projectionLog.add([stamp(afterOf(task.record, task.record.outputs.projectedCurrentFc))]);
            }
            await pause(PAUSE_MS);
        }
        if (made > 0) logger.verbose(`SWG Assist: ${made} projected FC point${made === 1 ? '' : 's'} added for the Water panel.`);
        return true;
    }
    catch (err) {
        logger.warn(`SWG Assist: could not update the projected FC points: ${err && err.message}`);
        return false;
    }
    finally {
        busy = false;
        if (again) { again = false; void updateProjectionPoints(cfg); }
    }
}

// The model that drove a run, from its apply record: the capability, the variant, the version and the check its run was made at. Undefined for a run the
// built-in calculation drove.
export function drivenOf(r: any): { id: string; variant: string; version: number; run: number } | undefined {
    const c = r && r.drivenBy && r.outputs && r.outputs.control;
    const m = c ? parseModelRef(r.drivenBy) : undefined;
    const run = c && typeof c.run === 'string' ? new Date(c.run).getTime() : NaN;
    return m && typeof c.version === 'number' && isFinite(run) ? { id: m.id, variant: m.variant, version: c.version, run: run } : undefined;
}
// The points of the runs a model drove, asked of that model (FC model contract 1.3, lineAt), one call per run. A point the model cannot give now (its
// plugin not loaded, its fit gone, an hour it cannot work out yet) is left out and asked for again at the next update; it is never filled in with the
// built-in calculation's. Returns how many points were added.
export async function modelPoints(tasks: { kind: ProjectionKind; t: number; run: number; runRecord?: any; record?: any }[], stamp: (p: ProjectionPoint) => ProjectionPoint,
    afterOf: (r: any, fc: number) => ProjectionPoint, reg: CapabilityRegistry = capabilities): Promise<number> {
    let made = 0;
    const byRun = new Map<number, typeof tasks>();
    for (const x of tasks) {
        if (x.kind === 'after' && x.record) { projectionLog.add([stamp(afterOf(x.record, x.record.outputs.projectedCurrentFc))]); made++; continue; }
        const l = byRun.get(x.run); if (l) l.push(x); else byRun.set(x.run, [x]);
    }
    for (const list of byRun.values()) {
        const d = drivenOf(list[0].runRecord);
        if (!d) continue;
        try {
            const impl: any = reg.get(d.id, '1.3');
            if (!impl || typeof impl.lineAt !== 'function') continue;
            // a `reading` point is what the run expected a minute before the test (as the built-in one is)
            const at = (x: { kind: ProjectionKind; t: number }) => x.kind === 'reading' ? x.t - 60000 : x.t;
            const got: any = await impl.lineAt(d.variant, d.version, d.run, list.map(at));
            if (!Array.isArray(got)) continue;
            const fcAt = new Map<number, number>(got.filter((p: any) => p && typeof p.fc === 'number').map((p: any) => [p.t, p.fc] as [number, number]));
            const pts: ProjectionPoint[] = [];
            for (const x of list) { const fc = fcAt.get(at(x)); if (typeof fc === 'number') pts.push(stamp({ t: x.t, fc: round2(fc), kind: x.kind, run: x.run })); }
            projectionLog.add(pts);
            made += pts.length;
        }
        catch (err) { logger.verbose(`SWG Assist: the active model's projected FC points could not be worked out yet: ${err && err.message}`); }
        await pause(PAUSE_MS);
    }
    return made;
}

// Called every ten minutes (with the salt sample): once for each hour, brings the points up to date so the hourly point of the hour just begun is written.
// It reads nothing until the hour changes, and tries again at the next call when the PoolMath page has not been read yet.
let lastHourDone = 0;
export async function updateHourlyProjection(cfg: { shareCode: string; poolName?: string; chlorCycle?: ChlorCycle }): Promise<void> {
    const hour = Math.floor(Date.now() / 3600000) * 3600000;
    if (hour === lastHourDone || busy || !cfg.shareCode) return;
    if (await updateProjectionPoints(cfg)) lastHourDone = hour;
}
