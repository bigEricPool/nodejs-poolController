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

// The conditions log: every input a model of the pool may read, from every sensor, in every state, with the states themselves, so a reading can be
// read later for what it was. It began (2026-11) as an hourly record of the solar (array) and air sensors for the SWG Assist bench; those first
// lines ({ t, n, solar, solarHi, air }) stay valid and every line still carries those fields.
//
// The pool's sensors (user, 2026-12-08): water (water1) is the pool's temperature whenever the pump runs; air is right at any time; solar is the
// array sensor, a black sensor mounted beside the collectors that stands in for the array's temperature as if no water flowed through it (right at
// any time, as what it is: not the air, not the water); the solar return (solar2 here, the sensor named by controller.solar.returnSensor) is the
// water coming back from the collectors, right only while the solar valve is open and the water has settled.
//
// Sampled every SAMPLE_MS (ConditionSample, built from njsPC's state by ConditionSample.ts), summed over the hour, and written as one line of
// data/sensorHistoryHourly.jsonl when the hour is over:
//   t        the hour's start (ms)                n    samples          sec   seconds watched (njsPC running: 3600 for a whole hour)
//   solar, solarHi, air                          the solar sensor's mean and high and the air sensor's mean, in F, over all readings (as before)
//   v        2 for a line written by this version (the fields below)
//   temps    each temperature sensor (water1, water2, solar, solar2, air): { n, avg, min, max } in F, and for a sensor that reads what it is
//            meant to only with water flowing past it, the same split: { flow, still } (ConditionSample.flowAt: the water sensor while a pump
//            runs, the solar return while the valve is open and settled).
//   on       seconds each state was on in the hour: body<id>, circuit<id>, feature<id>, group<id>, pump<id>.r<relay>, heater<id>,
//            heater<id>.cool, solar (any solar heater running), chlor<id>.power, chlor<id>.answering, rem.<server> (njsPC connected to it),
//            weather (the weather station was read without error). A state never known in the hour is left out; known and off is 0.
//   speed    per pump, seconds at each speed (the speed id of PumpPower.ts, -1 off) and wh, the watt-hours from the speeds' watts
//   chlor    per chlorinator: set (the setpoint %), tgt (its target output %), out and outMax (the output % it reported), st (statuses other
//            than 0 seen), salt, saltMin, saltMax (ppm)
// A missing reading is left out, never written as 0. A reading outside -40 to 200 F (an unplugged sensor reads about -1,931) is left out.
//
// The hour in progress is saved every PARTIAL_SAVE_MS and at exit (data/sensorHistoryHour.partial.json) and taken up again after a restart in the
// same hour; one from an hour already over is written as that hour's line. Kept two years (KEEP_MS).
//
// Beside it, data/conditionEvents.jsonl holds what happened between the hours, each with its time (ISO, UTC):
//   { t, k, on }                    a state above changed (seen at the sample, so within SAMPLE_MS); atStart: true when the change happened
//                                   while njsPC was not running (the first sample after a start differs from the last one before the stop)
//   { t, ev: 'start', lastAlive }   njsPC started; lastAlive is the last sample of the run before, so the outage is the span between
//   { t, ev: 'settings', section, changes: [{ p, from, to }] }   a setting a model's inputs depend on changed (see SettingsAudit); baseline: true
//                                   with the values the first time a section is seen. Secrets are never written.
// data/conditionEvents.backfill.jsonl holds the same kind of state lines rebuilt from older logs (ConditionBackfill.ts), each with src.
//
// Every line, hour and event, carries v, the version of the samplers' shape (CONDITIONS_V). Lines written before the field existed have none and
// read as version 1 (conditionsLineVersion); they are read as they are, never rewritten. A reader that needs to tell the shapes apart goes by v,
// so a later change to a sampler bumps CONDITIONS_V and leaves the old lines readable. The samplers record raw readings and state flags only:
// what a reading means for a model (fills, which hours count) is worked out by the reader.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger/Logger';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const KEEP_MS = 731 * DAY_MS;
export const SAMPLE_MS = 10000;
// The version written on every line (see the top). 2: the hour line with temps/on/speed/chlor and the event lines beside it.
export const CONDITIONS_V = 2;
const MAX_CREDIT_MS = 15000;          // the most one sample can credit: a longer gap means nothing was watching
const PARTIAL_SAVE_MS = 5 * 60000;

export interface Stat { n: number; avg: number; min: number; max: number; }
export interface SensorStat extends Stat { [split: string]: any; }
export interface SensorHour {
    t: number; n: number; solar?: number; solarHi?: number; air?: number;
    v?: number; sec?: number;
    temps?: { [sensor: string]: SensorStat };
    on?: { [state: string]: number };
    speed?: { [pump: string]: { [speed: string]: number } };
    wh?: { [pump: string]: number };
    chlor?: { [id: string]: { set?: number; tgt?: number; out?: number; outMax?: number; st?: number[]; salt?: number; saltMin?: number; saltMax?: number } };
}
// One sample of the conditions. Temperatures in F (the caller converts C); undefined is not known.
export interface ConditionSample {
    temps: { [sensor: string]: number | undefined };
    flowAt?: { [sensor: string]: boolean };          // for a sensor that needs water flowing past it: whether it does now (see splitOf)
    on: { [state: string]: boolean | undefined };
    speed?: { [pump: string]: { id: number; watts: number } };
    chlor?: { [id: string]: { set?: number; tgt?: number; out?: number; st?: number; salt?: number } };
}
export interface ConditionEvent { t: string; v?: number; k?: string; on?: boolean; ev?: string; atStart?: boolean; src?: string;[x: string]: any; }
// The version of a line, hour or event: its v, or 1 for a line written before v existed.
export function conditionsLineVersion(line: { v?: any }): number {
    return line && typeof line.v === 'number' && isFinite(line.v) ? line.v : 1;
}
// An event line with the version, put right after its time (a line that already has one keeps it).
export function versionedEvent(e: ConditionEvent): ConditionEvent {
    return typeof e.v === 'number' ? e : Object.assign({ t: e.t, v: CONDITIONS_V }, e);
}

const usable = (x: any): x is number => typeof x === 'number' && isFinite(x) && x > -40 && x < 200;
const num = (x: any): x is number => typeof x === 'number' && isFinite(x);
// The split of a sensor's reading: 'flow' when water flows past a sensor that needs it, 'still' when not, undefined for a sensor right at any time.
export function splitOf(sensor: string, s: ConditionSample): string | undefined {
    const f = s.flowAt ? s.flowAt[sensor] : undefined;
    return typeof f === 'boolean' ? (f ? 'flow' : 'still') : undefined;
}

interface StatAcc { n: number; sum: number; min: number; max: number; }
interface ChlorAcc { set?: number; tgt?: number; outSum: number; outN: number; outMax?: number; st: number[]; salt?: number; saltMin?: number; saltMax?: number; }
// The hour being summed (saved as is to the partial file).
export interface HourAcc {
    t: number; n: number; sec: number; lastAt?: number;
    temps: { [sensor: string]: StatAcc & { split?: { [b: string]: StatAcc } } };
    on: { [state: string]: number };
    speed: { [pump: string]: { [speed: string]: number } };
    wh: { [pump: string]: number };
    chlor: { [id: string]: ChlorAcc };
    last?: { [state: string]: boolean };              // the states at the newest sample (to see changes across a restart)
}
const newAcc = (t: number): HourAcc => ({ t: t, n: 0, sec: 0, temps: {}, on: {}, speed: {}, wh: {}, chlor: {} });
const addStat = (a: StatAcc | undefined, v: number): StatAcc => {
    if (!a) return { n: 1, sum: v, min: v, max: v };
    a.n++; a.sum += v; if (v < a.min) a.min = v; if (v > a.max) a.max = v; return a;
};
const r2 = (x: number) => Math.round(x * 100) / 100;
const statOf = (a: StatAcc): Stat => ({ n: a.n, avg: r2(a.sum / a.n), min: r2(a.min), max: r2(a.max) });

// Adds one sample to the hour. `creditS` is the time since the sample before (0 for the first of a run).
export function addSample(acc: HourAcc, s: ConditionSample, creditS: number): void {
    acc.n++;
    acc.sec += creditS;
    for (const k of Object.keys(s.temps || {})) {
        const v = s.temps[k];
        if (!usable(v)) continue;
        const a = acc.temps[k] = addStat(acc.temps[k], v) as any;
        const b = splitOf(k, s);
        if (b) { a.split = a.split || {}; a.split[b] = addStat(a.split[b], v); }
    }
    for (const k of Object.keys(s.on || {})) {
        const v = s.on[k];
        if (typeof v !== 'boolean') continue;
        acc.on[k] = (acc.on[k] || 0) + (v ? creditS : 0);
    }
    for (const p of Object.keys(s.speed || {})) {
        const x = s.speed[p];
        if (!x || !num(x.id)) continue;
        const m = acc.speed[p] || (acc.speed[p] = {});
        m[x.id] = (m[x.id] || 0) + creditS;
        if (num(x.watts) && x.id >= 0) acc.wh[p] = (acc.wh[p] || 0) + x.watts * creditS / 3600;
    }
    for (const id of Object.keys(s.chlor || {})) {
        const c = s.chlor[id];
        if (!c) continue;
        const a = acc.chlor[id] || (acc.chlor[id] = { outSum: 0, outN: 0, st: [] });
        if (num(c.set)) a.set = c.set;
        if (num(c.tgt)) a.tgt = c.tgt;
        if (num(c.out)) { a.outSum += c.out; a.outN++; a.outMax = Math.max(a.outMax ?? c.out, c.out); }
        if (num(c.st) && c.st !== 0 && a.st.indexOf(c.st) < 0) a.st.push(c.st);
        if (num(c.salt) && c.salt > 0) { a.salt = c.salt; a.saltMin = Math.min(a.saltMin ?? c.salt, c.salt); a.saltMax = Math.max(a.saltMax ?? c.salt, c.salt); }
    }
}
// The line written for an hour.
export function hourLine(acc: HourAcc): SensorHour {
    const h: SensorHour = { t: acc.t, n: acc.n };
    const solar = acc.temps.solar, air = acc.temps.air;
    if (solar) { h.solar = r2(solar.sum / solar.n); h.solarHi = r2(solar.max); }
    if (air) h.air = r2(air.sum / air.n);
    h.v = CONDITIONS_V;
    h.sec = Math.round(acc.sec);
    const temps: { [k: string]: SensorStat } = {};
    for (const k of Object.keys(acc.temps)) {
        const a = acc.temps[k];
        const st: SensorStat = statOf(a);
        if (a.split) for (const b of Object.keys(a.split)) st[b] = statOf(a.split[b]);
        temps[k] = st;
    }
    if (Object.keys(temps).length) h.temps = temps;
    if (Object.keys(acc.on).length) { h.on = {}; for (const k of Object.keys(acc.on)) h.on[k] = Math.round(acc.on[k]); }
    if (Object.keys(acc.speed).length) {
        h.speed = {};
        for (const p of Object.keys(acc.speed)) { h.speed[p] = {}; for (const s of Object.keys(acc.speed[p])) h.speed[p][s] = Math.round(acc.speed[p][s]); }
    }
    if (Object.keys(acc.wh).length) { h.wh = {}; for (const p of Object.keys(acc.wh)) h.wh[p] = Math.round(acc.wh[p] * 10) / 10; }
    if (Object.keys(acc.chlor).length) {
        h.chlor = {};
        for (const id of Object.keys(acc.chlor)) {
            const a = acc.chlor[id], c: any = {};
            if (num(a.set)) c.set = a.set;
            if (num(a.tgt)) c.tgt = a.tgt;
            if (a.outN > 0) { c.out = r2(a.outSum / a.outN); c.outMax = a.outMax; }
            if (a.st.length) c.st = a.st.slice().sort((x, y) => x - y);
            if (num(a.salt)) { c.salt = a.salt; c.saltMin = a.saltMin; c.saltMax = a.saltMax; }
            h.chlor[id] = c;
        }
    }
    return h;
}
// Kept for the first lines' tests and readers: the old two-sensor hour.
export function sensorHourOf(t: number, solar: number[], air: number[]): SensorHour {
    const mean = (a: number[]) => Math.round(a.reduce((s, x) => s + x, 0) / a.length * 100) / 100;
    const h: SensorHour = { t: t, n: Math.max(solar.length, air.length) };
    if (solar.length) { h.solar = mean(solar); h.solarHi = Math.max(...solar); }
    if (air.length) h.air = mean(air);
    return h;
}
// The state lines between two samples: each state known in both that differs.
export function stateChanges(prev: { [k: string]: boolean } | undefined, s: ConditionSample, now: number, atStart: boolean): ConditionEvent[] {
    const out: ConditionEvent[] = [];
    if (!prev) return out;
    for (const k of Object.keys(s.on || {})) {
        const v = s.on[k];
        if (typeof v !== 'boolean' || typeof prev[k] !== 'boolean' || prev[k] === v) continue;
        const e: ConditionEvent = { t: new Date(now).toISOString(), k: k, on: v };
        if (atStart) e.atStart = true;
        out.push(e);
    }
    return out;
}
// Seconds each hour a state matching `match` was on, from state lines (oldest first), for the hours [from, to). A state before its first line
// is not known; with several matching keys an hour counts while any is on.
export function onSecondsByHour(events: ConditionEvent[], match: (k: string) => boolean, from: number, to: number): Map<number, number> {
    const out = new Map<number, number>();
    const cur: { [k: string]: boolean } = {};
    let anyOn = false, since = 0, known = false;
    const credit = (a: number, b: number) => {
        a = Math.max(a, from); b = Math.min(b, to);
        for (let h = Math.floor(a / HOUR_MS) * HOUR_MS; h < b; h += HOUR_MS) {
            const s = Math.max(a, h), e = Math.min(b, h + HOUR_MS);
            if (e > s) out.set(h, (out.get(h) || 0) + (e - s) / 1000);
        }
    };
    const evs = events.filter(e => e && typeof e.k === 'string' && typeof e.on === 'boolean' && match(e.k)).map(e => ({ t: Date.parse(e.t), k: e.k, on: e.on })).filter(e => isFinite(e.t)).sort((a, b) => a.t - b.t);
    for (const e of evs) {
        if (e.t >= to) break;
        if (known && anyOn) credit(since, e.t);
        cur[e.k] = e.on;
        anyOn = Object.keys(cur).some(k => cur[k]);
        since = e.t; known = true;
        // an hour from the first line on is known even when nothing was on in it
        for (let h = Math.max(from, Math.floor(e.t / HOUR_MS) * HOUR_MS); h < Math.min(to, e.t + HOUR_MS); h += HOUR_MS) if (!out.has(h)) out.set(h, 0);
    }
    if (known && anyOn) credit(since, to);
    if (known) for (let h = Math.max(from, Math.floor(since / HOUR_MS) * HOUR_MS); h < to; h += HOUR_MS) if (!out.has(h)) out.set(h, 0);
    for (const h of Array.from(out.keys())) out.set(h, Math.min(3600, Math.round(out.get(h))));
    return out;
}

function readLines<T>(f: string, ok: (r: any) => boolean): T[] {
    const out: T[] = [];
    if (!fs.existsSync(f)) return out;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line); if (r && ok(r)) out.push(r); } catch (err) { /* a broken line is skipped */ }
    }
    return out;
}

export class SensorHistory {
    private acc: HourAcc | undefined;
    private rows: SensorHour[] | undefined;
    private events_: ConditionEvent[] | undefined;
    private trimmedAt = 0;
    private lastPartialSave = 0;
    private resumed = false;
    private sampledThisRun = false;
    private timer: NodeJS.Timeout | undefined;
    private exitHooked = false;
    constructor(private dir: () => string = () => path.join(process.cwd(), 'data')) { }
    public file(): string { return path.join(this.dir(), 'sensorHistoryHourly.jsonl'); }
    public partialFile(): string { return path.join(this.dir(), 'sensorHistoryHour.partial.json'); }
    public eventsFile(): string { return path.join(this.dir(), 'conditionEvents.jsonl'); }
    public backfillFile(): string { return path.join(this.dir(), 'conditionEvents.backfill.jsonl'); }

    // Samples every SAMPLE_MS with `read` (ConditionSample.ts) until stop().
    public start(read: () => ConditionSample) {
        if (this.timer) return;
        this.timer = setInterval(() => {
            try { this.sample(read(), Date.now()); } catch (err) { logger.warn(`Conditions log: could not take a sample: ${err.message}`); }
        }, SAMPLE_MS);
        if (!this.exitHooked) { this.exitHooked = true; process.on('exit', () => { try { this.savePartial(true); } catch (err) { /* nothing more can be done at exit */ } }); }
    }
    public stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; try { this.savePartial(true); } catch (err) { /* as at exit */ } }

    // Takes up the hour saved before a restart: the same hour goes on; an hour already over is written. Writes the start line.
    private resume(now: number) {
        this.resumed = true;
        let saved: HourAcc | undefined;
        try { if (fs.existsSync(this.partialFile())) saved = JSON.parse(fs.readFileSync(this.partialFile(), 'utf8')); }
        catch (err) { logger.warn(`Conditions log: could not read the saved hour: ${err.message}`); }
        const start = Math.floor(now / HOUR_MS) * HOUR_MS;
        const lastAlive = saved && num(saved.lastAt) ? saved.lastAt : undefined;
        this.appendEvents([{ t: new Date(now).toISOString(), ev: 'start', lastAlive: lastAlive ? new Date(lastAlive).toISOString() : undefined }]);
        if (!saved || !num(saved.t) || saved.t > start) return;
        const last = saved.last;
        if (saved.t === start) { this.acc = saved; this.acc.lastAt = undefined; }
        else if (!this.all().some(r => r.t === saved.t)) this.writeHour(saved);
        if (!this.acc) { this.acc = newAcc(start); }
        this.acc.last = last;
    }
    // One sample (now from the clock; tests pass their own).
    public sample(s: ConditionSample, now: number = Date.now()) {
        if (!this.resumed) this.resume(now);
        const start = Math.floor(now / HOUR_MS) * HOUR_MS;
        if (this.acc && this.acc.t !== start) {
            const prev = this.acc;
            if (start > prev.t) { if (prev.n > 0) this.writeHour(prev); }
            this.acc = newAcc(start);
            this.acc.last = prev.last;
            this.acc.lastAt = start > prev.t ? prev.lastAt : undefined;
        }
        if (!this.acc) this.acc = newAcc(start);
        const a = this.acc;
        // The time since the sample before (in this run, at most MAX_CREDIT_MS) is credited to the state seen now. At the turn of an hour the
        // few seconds before it go to the new hour, so an hour's sec is 3600 give or take one sample.
        const credit = num(a.lastAt) && now > a.lastAt ? Math.min(now - a.lastAt, MAX_CREDIT_MS) / 1000 : 0;
        addSample(a, s, credit);
        // the first sample of a run is compared with the last one before the stop: a difference happened while njsPC was not running
        const evs = stateChanges(a.last, s, now, !this.sampledThisRun);
        this.sampledThisRun = true;
        if (evs.length) this.appendEvents(evs);
        a.last = a.last || {};
        for (const k of Object.keys(s.on || {})) if (typeof s.on[k] === 'boolean') a.last[k] = s.on[k] as boolean;
        a.lastAt = now;
        if (now - this.lastPartialSave >= PARTIAL_SAVE_MS) this.savePartial(false);
    }
    private savePartial(sync: boolean) {
        if (!this.acc) return;
        this.lastPartialSave = Date.now();
        const f = this.partialFile(), text = JSON.stringify(this.acc);
        try {
            fs.mkdirSync(path.dirname(f), { recursive: true });
            if (sync) { fs.writeFileSync(f, text); return; }
            fs.promises.writeFile(f + '.tmp', text).then(() => fs.promises.rename(f + '.tmp', f)).catch(err => logger.warn(`Conditions log: could not save the hour in progress: ${err.message}`));
        }
        catch (err) { logger.warn(`Conditions log: could not save the hour in progress: ${err.message}`); }
    }
    private writeHour(acc: HourAcc) {
        const h = hourLine(acc);
        try {
            const f = this.file();
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.appendFileSync(f, JSON.stringify(h) + '\n');
            if (this.rows) this.rows.push(h);
            if (h.t - this.trimmedAt > 7 * DAY_MS) { this.trimmedAt = h.t; this.trim(h.t); }
        }
        catch (err) { logger.warn(`Conditions log: could not save an hour: ${err.message}`); }
    }
    public appendEvents(evs: ConditionEvent[]) {
        if (!evs.length) return;
        evs = evs.map(versionedEvent);
        try {
            const f = this.eventsFile();
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.appendFileSync(f, evs.map(e => JSON.stringify(e)).join('\n') + '\n');
            if (this.events_) this.events_.push(...evs);
        }
        catch (err) { logger.warn(`Conditions log: could not save an event: ${err.message}`); }
    }
    private trim(now: number) {
        const keep = this.all().filter(r => r.t >= now - KEEP_MS);
        if (this.rows && keep.length !== this.rows.length) {
            const f = this.file();
            fs.writeFileSync(f + '.tmp', keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''));
            fs.renameSync(f + '.tmp', f);
            this.rows = keep;
        }
        const evs = this.events(0, Infinity, false);
        const cut = now - KEEP_MS;
        if (evs.length && Date.parse(evs[0].t) < cut - 31 * DAY_MS) {
            const kept = evs.filter(e => Date.parse(e.t) >= cut);
            const f = this.eventsFile();
            fs.writeFileSync(f + '.tmp', kept.map(e => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''));
            fs.renameSync(f + '.tmp', f);
            this.events_ = kept;
        }
    }
    private all(): SensorHour[] {
        if (this.rows) return this.rows;
        let out: SensorHour[] = [];
        try { out = readLines<SensorHour>(this.file(), r => typeof r.t === 'number'); }
        catch (err) { logger.warn(`Conditions log: could not read: ${err.message}`); }
        out.sort((a, b) => a.t - b.t);
        this.rows = out;
        return out;
    }
    // The completed hours that start in [from, to), oldest first.
    public hours(from: number, to: number): SensorHour[] { return this.all().filter(r => r.t >= from && r.t < to); }
    // The hour in progress as it stands (not yet written), or undefined.
    public current(): SensorHour | undefined { return this.acc && this.acc.n > 0 ? hourLine(this.acc) : undefined; }
    // The event lines in [from, to), oldest first; with the backfill (rebuilt from older logs) unless `withBackfill` is false.
    public events(from: number, to: number, withBackfill: boolean = true): ConditionEvent[] {
        if (!this.events_) {
            try { this.events_ = readLines<ConditionEvent>(this.eventsFile(), r => typeof r.t === 'string'); }
            catch (err) { logger.warn(`Conditions log: could not read the events: ${err.message}`); this.events_ = []; }
        }
        let evs = this.events_;
        if (withBackfill) {
            let bf: ConditionEvent[] = [];
            try { bf = readLines<ConditionEvent>(this.backfillFile(), r => typeof r.t === 'string'); } catch (err) { /* none */ }
            evs = evs.concat(bf);
        }
        return evs.filter(e => { const t = Date.parse(e.t); return t >= from && t < to; }).sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    }
    // The hours for the bench: each logged hour, with solarRunSec (seconds a solar heater ran; from the hour itself, else from the state lines,
    // the rebuilt ones included). The array sensor (solar) and the air sensor are right in every state, so they are given as they are.
    public benchHours(from: number, to: number): (SensorHour & { solarRunSec?: number })[] {
        const rows = this.hours(from, to);
        const old = rows.filter(r => !r.on || typeof r.on.solar !== 'number');
        // only the span of the hours that need it (from and to can be open-ended)
        const lo = old.length ? old[0].t : 0, hi = old.length ? old[old.length - 1].t + HOUR_MS : 0;
        const fromEvents = old.length ? onSecondsByHour(this.events(lo - 30 * DAY_MS, hi), k => k === 'solar', lo, hi) : new Map<number, number>();
        return rows.map(r => {
            const x: any = { t: r.t, n: r.n };
            if (num(r.solar)) x.solar = r.solar;
            if (num(r.solarHi)) x.solarHi = r.solarHi;
            if (num(r.air)) x.air = r.air;
            const run = r.on && typeof r.on.solar === 'number' ? r.on.solar : fromEvents.get(r.t);
            if (num(run)) x.solarRunSec = run;
            return x;
        });
    }
}
export const sensorHistory = new SensorHistory();

// The air sensor's hourly record began 2026-12-06; the weather station's hours go back much further. stationAirFill gives every hour of
// [from, to) (an hour with no line gets { t, n: 0 }) the station's air for the hour (airStation, F) and, where the pool's own air sensor has no
// reading, a fill: the station's air moved by `offset`, the median of (pool air - station air) over the hours that have both (AIR_OFFSET_MIN_HOURS
// at least, else 0), as the bench fills its gaps (fillSensorGaps in the plugin). A fill is an estimate, kept apart in airFill: `air` stays the
// pool sensor's own reading or stays missing. Worked out when read, from the station's stored hours, so nothing is written over the log.
// A station hour is keyed by its local hour (lt 'YYYY-MM-DDTHH...', the hour its readings span), the log's by the local hour its start falls in.
export const AIR_OFFSET_MIN_HOURS = 24;
export interface StationAirHour { t: number; lt: string; temp?: number; }
export type AirFilledHour = SensorHour & { airStation?: number; airFill?: number };
const localHourStart = (lt: string): number | undefined => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})/.exec(lt || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4]).getTime() : undefined;
};
export function stationAirFill(rows: SensorHour[], station: StationAirHour[], from: number, to: number): { hours: AirFilledHour[]; offset: number; offsetHours: number; filled: number } {
    const byHour = new Map<number, number>();
    for (const w of station) {
        const h = localHourStart(w.lt);
        if (typeof h === 'number' && usable(w.temp)) byHour.set(h, w.temp);
    }
    const byRow = new Map<number, SensorHour>();
    for (const r of rows) byRow.set(r.t, r);
    const diffs: number[] = [];
    for (const r of rows) {
        const w = byHour.get(r.t);
        if (usable(r.air) && typeof w === 'number') diffs.push(r.air - w);
    }
    diffs.sort((a, b) => a - b);
    const offset = diffs.length >= AIR_OFFSET_MIN_HOURS ? r2(diffs[Math.floor(diffs.length / 2)]) : 0;
    const hours: AirFilledHour[] = [];
    let filled = 0;
    const first = Math.ceil(from / HOUR_MS) * HOUR_MS;
    for (let t = first; t < to; t += HOUR_MS) {
        const r = byRow.get(t), w = byHour.get(t);
        if (!r && typeof w !== 'number') continue;
        const x: AirFilledHour = r ? Object.assign({}, r) : { t: t, n: 0 };
        if (typeof w === 'number') {
            x.airStation = w;
            if (!usable(x.air)) { x.airFill = r2(w + offset); filled++; }
        }
        hours.push(x);
    }
    return { hours: hours, offset: offset, offsetHours: diffs.length, filled: filled };
}

