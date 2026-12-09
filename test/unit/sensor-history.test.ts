// The conditions log (controller/SensorHistory.ts): each hour of every sensor (split by flow for a sensor that needs water flowing past it), the
// seconds each state was on, pump speeds and chlorinator figures, written when the next hour starts; state changes as events; the hour in progress
// taken up again after a restart; and the hours given to the bench with the time solar ran.
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AIR_OFFSET_MIN_HOURS, CONDITIONS_V, ConditionSample, conditionsLineVersion, hourLine, onSecondsByHour, SensorHistory, sensorHourOf, splitOf, stationAirFill } from '../../controller/SensorHistory';

const H = 3600000;
const T = Date.UTC(2026, 10, 22, 14);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cond-'));
const sample = (o: Partial<ConditionSample> = {}): ConditionSample => ({ temps: {}, on: {}, ...o });
const lines = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(x => x).map(x => JSON.parse(x)) : [];

describe('the conditions log hour', () => {
    it('keeps every sensor with n, mean, min and max, split by flow for the sensors that need it, and the old fields', () => {
        const d = tmpDir();
        const s = new SensorHistory(() => d);
        s.sample(sample({ temps: { water1: 75, solar: 90, solar2: 76, air: 70 }, flowAt: { water1: true, solar2: false }, on: { body1: true, solar: false } }), T + 10000);
        s.sample(sample({ temps: { water1: 77, solar: 80, solar2: 84, air: 72 }, flowAt: { water1: true, solar2: true }, on: { body1: true, solar: true } }), T + 20000);
        s.sample(sample({ temps: { water1: 79, solar: -1931, solar2: 86, air: undefined }, flowAt: { water1: false, solar2: true }, on: { body1: false, solar: true } }), T + 30000);
        expect(s.hours(0, Infinity)).toEqual([]);
        s.sample(sample({ temps: {}, on: {} }), T + H + 10000);
        const [h] = s.hours(0, Infinity);
        expect(h.t).toBe(T);
        expect(h.n).toBe(3);
        expect(h.solar).toBe(85); expect(h.solarHi).toBe(90); expect(h.air).toBe(71);
        expect(h.v).toBe(2);
        expect(h.sec).toBe(20);
        expect(h.temps.water1).toEqual({ n: 3, avg: 77, min: 75, max: 79, flow: { n: 2, avg: 76, min: 75, max: 77 }, still: { n: 1, avg: 79, min: 79, max: 79 } });
        // the array sensor is right in every state: no split; the return is right only with the valve open and settled
        expect(h.temps.solar).toEqual({ n: 2, avg: 85, min: 80, max: 90 });
        expect(h.temps.solar2).toEqual({ n: 3, avg: 82, min: 76, max: 86, flow: { n: 2, avg: 85, min: 84, max: 86 }, still: { n: 1, avg: 76, min: 76, max: 76 } });
        expect(h.temps.air).toEqual({ n: 2, avg: 71, min: 70, max: 72 });
        expect(h.temps.water2).toBeUndefined();               // missing is missing, never 0
        // the state seen at a sample is credited the time since the sample before
        expect(h.on).toEqual({ body1: 10, solar: 20 });
    });
    it('splits only the sensors the sample says need flow', () => {
        const s = sample({ flowAt: { water1: true, solar2: false } });
        expect(splitOf('water1', s)).toBe('flow');
        expect(splitOf('solar2', s)).toBe('still');
        expect(splitOf('solar', s)).toBeUndefined();
        expect(splitOf('air', s)).toBeUndefined();
        expect(splitOf('water1', sample())).toBeUndefined();
    });
    it('keeps the pump speeds with watt-hours and the chlorinator figures', () => {
        const d = tmpDir();
        const s = new SensorHistory(() => d);
        s.sample(sample({ speed: { 50: { id: 1, watts: 360 } }, chlor: { 50: { set: 8, tgt: 8, out: 8, st: 0, salt: 3200 } } }), T);
        s.sample(sample({ speed: { 50: { id: 1, watts: 360 } }, chlor: { 50: { set: 10, tgt: 10, out: 10, st: 128, salt: 3300 } } }), T + 10000);
        s.sample(sample({ speed: { 50: { id: -1, watts: 0 } }, chlor: { 50: { set: 10, out: 0, salt: 0 } } }), T + 20000);
        const h = s.current();
        expect(h.speed).toEqual({ 50: { '1': 10, '-1': 10 } });
        expect(h.wh).toEqual({ 50: 1 });
        expect(h.chlor).toEqual({ 50: { set: 10, tgt: 10, out: 6, outMax: 10, st: [128], salt: 3300, saltMin: 3200, saltMax: 3300 } });
    });
    it('reads the first lines (solar and air only) as before', () => {
        expect(sensorHourOf(T, [], [70, 72])).toEqual({ t: T, n: 2, air: 71 });
        const d = tmpDir();
        fs.writeFileSync(path.join(d, 'sensorHistoryHourly.jsonl'), JSON.stringify({ t: T, n: 4, solar: 90, solarHi: 93, air: 70 }) + '\n');
        expect(new SensorHistory(() => d).hours(0, Infinity)).toEqual([{ t: T, n: 4, solar: 90, solarHi: 93, air: 70 }]);
    });
});

describe('events and restarts', () => {
    it('writes a state change with its time and a start line naming the last sample before', () => {
        const d = tmpDir();
        const s = new SensorHistory(() => d);
        s.sample(sample({ on: { circuit6: true, 'pump50.r1': true } }), T);
        s.sample(sample({ on: { circuit6: true, 'pump50.r1': false } }), T + 10000);
        const ev = lines(path.join(d, 'conditionEvents.jsonl'));
        expect(ev[0]).toEqual({ t: new Date(T).toISOString(), v: 2, ev: 'start' });
        expect(ev[1]).toEqual({ t: new Date(T + 10000).toISOString(), v: 2, k: 'pump50.r1', on: false });
        expect(ev.length).toBe(2);
    });
    it('takes up the hour in progress after a restart in the same hour, and marks what changed while stopped', () => {
        const d = tmpDir();
        const a = new SensorHistory(() => d);
        a.sample(sample({ temps: { air: 70 }, on: { circuit3: false } }), T + 10000);
        a.sample(sample({ temps: { air: 72 }, on: { circuit3: false } }), T + 20000);
        a.stop();
        const b = new SensorHistory(() => d);
        b.sample(sample({ temps: { air: 74 }, on: { circuit3: true } }), T + 600000);      // stopped for almost 10 minutes: not credited
        b.sample(sample({ temps: { air: 74 }, on: { circuit3: true } }), T + 610000);
        b.sample(sample({ temps: {}, on: {} }), T + H);
        const [h] = b.hours(0, Infinity);
        expect(h.n).toBe(4);
        expect(h.temps.air.n).toBe(4);
        expect(h.sec).toBe(20);
        expect(h.on).toEqual({ circuit3: 10 });
        const ev = lines(path.join(d, 'conditionEvents.jsonl'));
        expect(ev.filter(e => e.ev === 'start')[1]).toEqual({ t: new Date(T + 600000).toISOString(), v: 2, ev: 'start', lastAlive: new Date(T + 20000).toISOString() });
        expect(ev.find(e => e.k === 'circuit3')).toEqual({ t: new Date(T + 600000).toISOString(), v: 2, k: 'circuit3', on: true, atStart: true });
    });
    it('writes the saved hour when the restart comes after it ended, once', () => {
        const d = tmpDir();
        const a = new SensorHistory(() => d);
        a.sample(sample({ temps: { air: 70 } }), T + 10000);
        a.stop();
        const b = new SensorHistory(() => d);
        b.sample(sample({ temps: { air: 60 } }), T + 3 * H);
        expect(b.hours(0, Infinity).map(r => [r.t, r.n])).toEqual([[T, 1]]);
        b.stop();
        const c = new SensorHistory(() => d);
        c.sample(sample({ temps: { air: 60 } }), T + 3 * H + 20000);
        expect(c.hours(0, Infinity).map(r => r.t)).toEqual([T]);
    });
    it('counts the seconds a state was on in each hour from its change lines', () => {
        const ev = [
            { t: new Date(T + 30 * 60000).toISOString(), k: 'solar', on: true },
            { t: new Date(T + H + 15 * 60000).toISOString(), k: 'solar', on: false },
            { t: new Date(T + H + 20 * 60000).toISOString(), k: 'circuit6', on: true }
        ];
        const m = onSecondsByHour(ev, k => k === 'solar', T - H, T + 3 * H);
        expect(m.get(T - H)).toBeUndefined();                // before the first line: not known
        expect(m.get(T)).toBe(1800);
        expect(m.get(T + H)).toBe(900);
        expect(m.get(T + 2 * H)).toBe(0);                     // known off
    });
    it('gives the bench the array and air sensors as they are and the time solar ran, from the hour or the rebuilt lines', () => {
        const d = tmpDir();
        fs.writeFileSync(path.join(d, 'sensorHistoryHourly.jsonl'), [
            { t: T, n: 4, solar: 90, solarHi: 93 },
            { t: T + H, n: 360, solar: 85, v: 2, temps: { solar: { n: 360, avg: 85, min: 80, max: 90, solarOff: { n: 60, avg: 88, min: 86, max: 90 } } }, on: { solar: 3000 } }
        ].map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(path.join(d, 'conditionEvents.backfill.jsonl'), JSON.stringify({ t: new Date(T + 40 * 60000).toISOString(), k: 'solar', on: true, src: 'solarLog' }) + '\n');
        const rows = new SensorHistory(() => d).benchHours(0, Infinity);
        expect(rows[0]).toEqual({ t: T, n: 4, solar: 90, solarHi: 93, solarRunSec: 1200 });
        expect(rows[1]).toEqual({ t: T + H, n: 360, solar: 85, solarRunSec: 3000 });
    });
    it('rounds the hour line', () => {
        const h = hourLine({ t: T, n: 1, sec: 9.6, temps: { air: { n: 3, sum: 211.333, min: 70.111, max: 71.006 } }, on: {}, speed: {}, wh: {}, chlor: {} });
        expect(h).toEqual({ t: T, n: 1, air: 70.44, v: 2, sec: 10, temps: { air: { n: 3, avg: 70.44, min: 70.11, max: 71.01 } } });
    });
});

describe('the station air fill', () => {
    // a station hour as the weather log keeps it: lt the local time of the hour's last reading, t a moment before the hour ends
    const pad = (x: number) => String(x).padStart(2, '0');
    const st = (start: number, temp: number) => {
        const d = new Date(start);
        return { t: start + H - 8000, lt: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:59:52`, temp: temp };
    };
    const T0 = new Date(2026, 11, 1, 0).getTime();
    it('fills only the hours with no pool air, apart from air, moved by the median difference once there are enough hours with both', () => {
        const rows: any[] = [], station: any[] = [];
        for (let i = 0; i < AIR_OFFSET_MIN_HOURS; i++) { rows.push({ t: T0 + (10 + i) * H, n: 360, air: 70 + 1.5 }); station.push(st(T0 + (10 + i) * H, 70)); }
        rows.push({ t: T0 + 50 * H, n: 360, solar: 80 });         // a log hour with no air reading
        station.push(st(T0 + 50 * H, 60), st(T0 + 2 * H, 65));    // the second is before the log began
        const f = stationAirFill(rows, station, T0, T0 + 60 * H);
        expect(f.offset).toBe(1.5);
        expect(f.offsetHours).toBe(AIR_OFFSET_MIN_HOURS);
        expect(f.filled).toBe(2);
        const at = (t: number) => f.hours.find(h => h.t === t);
        expect(at(T0 + 2 * H)).toEqual({ t: T0 + 2 * H, n: 0, airStation: 65, airFill: 66.5 });
        expect(at(T0 + 50 * H)).toEqual({ t: T0 + 50 * H, n: 360, solar: 80, airStation: 60, airFill: 61.5 });
        // a pool reading is never replaced, and its hour carries no fill
        expect(at(T0 + 10 * H)).toEqual({ t: T0 + 10 * H, n: 360, air: 71.5, airStation: 70 });
        // hours with neither are left out; the rows given are not changed
        expect(at(T0 + 3 * H)).toBeUndefined();
        expect(rows[AIR_OFFSET_MIN_HOURS]).toEqual({ t: T0 + 50 * H, n: 360, solar: 80 });
        expect(f.hours.map(h => h.t)).toEqual([...f.hours.map(h => h.t)].sort((a, b) => a - b));
    });
    it('takes the station as it is with too few hours to compare, and skips unusable station readings', () => {
        const f = stationAirFill([{ t: T0, n: 360, air: 75 }], [st(T0, 70), st(T0 + H, 68), st(T0 + 2 * H, -999)], T0, T0 + 3 * H);
        expect(f.offset).toBe(0);
        expect(f.offsetHours).toBe(1);
        expect(f.hours).toEqual([{ t: T0, n: 360, air: 75, airStation: 70 }, { t: T0 + H, n: 0, airStation: 68, airFill: 68 }]);
    });
});

describe('the version on every line', () => {
    it('writes v on every new hour and event line, and reads the lines from before v beside them as version 1', () => {
        const d = tmpDir();
        // lines written before v: an old two-sensor hour and old event lines
        fs.writeFileSync(path.join(d, 'sensorHistoryHourly.jsonl'), JSON.stringify({ t: T - 3 * H, n: 4, solar: 90, solarHi: 93, air: 70 }) + '\n');
        fs.writeFileSync(path.join(d, 'conditionEvents.jsonl'), JSON.stringify({ t: new Date(T - 3 * H).toISOString(), k: 'circuit6', on: true }) + '\n'
            + JSON.stringify({ t: new Date(T - 2 * H).toISOString(), ev: 'settings', section: 'solar', changes: [{ p: 'x', from: 1, to: 2 }] }) + '\n');
        const s = new SensorHistory(() => d);
        s.sample(sample({ temps: { air: 70 }, on: { circuit6: true } }), T);
        s.sample(sample({ temps: { air: 71 }, on: { circuit6: false } }), T + 10000);
        s.appendEvents([{ t: new Date(T + 20000).toISOString(), ev: 'settings', section: 'pumps', changes: [{ p: 'y', from: 1, to: 2 }] }]);
        s.sample(sample({ temps: { air: 72 }, on: { circuit6: false } }), T + H + 1000);
        const hours = lines(path.join(d, 'sensorHistoryHourly.jsonl'));
        expect(hours.map(conditionsLineVersion)).toEqual([1, CONDITIONS_V]);
        expect(hours[1].v).toBe(2);
        const ev = lines(path.join(d, 'conditionEvents.jsonl'));
        expect(ev.map(conditionsLineVersion)).toEqual([1, 1, 2, 2, 2]);
        expect(Object.keys(ev[3]).slice(0, 2)).toEqual(['t', 'v']);
        // both kinds read: the hours and the events, old and new, oldest first
        const r = new SensorHistory(() => d);
        expect(r.hours(0, Infinity).map(h => h.t)).toEqual([T - 3 * H, T]);
        expect(r.hours(0, Infinity)[0]).toEqual({ t: T - 3 * H, n: 4, solar: 90, solarHi: 93, air: 70 });
        expect(r.events(0, Infinity, false).map(e => e.ev || e.k)).toEqual(['circuit6', 'settings', 'start', 'circuit6', 'settings']);
        expect(r.benchHours(0, Infinity).map(h => h.air)).toEqual([70, 70.5]);
    });
});
