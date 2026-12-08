// The conditions log (controller/SensorHistory.ts): each hour of every sensor (with the split by the state that gives a reading its meaning), the
// seconds each state was on, pump speeds and chlorinator figures, written when the next hour starts; state changes as events; the hour in progress
// taken up again after a restart; and the hours given to the bench with the time solar ran.
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { ConditionSample, hourLine, onSecondsByHour, SensorHistory, sensorHourOf, splitOf } from '../../controller/SensorHistory';

const H = 3600000;
const T = Date.UTC(2026, 10, 22, 14);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cond-'));
const sample = (o: Partial<ConditionSample> = {}): ConditionSample => ({ temps: {}, on: {}, ...o });
const lines = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(x => x).map(x => JSON.parse(x)) : [];

describe('the conditions log hour', () => {
    it('keeps every sensor with n, mean, min and max, split by the state that gives it its meaning, and the old fields', () => {
        const d = tmpDir();
        const s = new SensorHistory(() => d);
        s.sample(sample({ temps: { water1: 75, solar: 90, air: 70 }, flow: true, solarOn: false, on: { body1: true, solar: false } }), T + 10000);
        s.sample(sample({ temps: { water1: 77, solar: 80, air: 72 }, flow: true, solarOn: true, on: { body1: true, solar: true } }), T + 20000);
        s.sample(sample({ temps: { water1: 79, solar: -1931, air: undefined }, flow: false, solarOn: true, on: { body1: false, solar: true } }), T + 30000);
        expect(s.hours(0, Infinity)).toEqual([]);
        s.sample(sample({ temps: {}, on: {} }), T + H + 10000);
        const [h] = s.hours(0, Infinity);
        expect(h.t).toBe(T);
        expect(h.n).toBe(3);
        expect(h.solar).toBe(85); expect(h.solarHi).toBe(90); expect(h.air).toBe(71);
        expect(h.v).toBe(2);
        expect(h.sec).toBe(20);
        expect(h.temps.water1).toEqual({ n: 3, avg: 77, min: 75, max: 79, flow: { n: 2, avg: 76, min: 75, max: 77 }, still: { n: 1, avg: 79, min: 79, max: 79 } });
        expect(h.temps.solar).toEqual({ n: 2, avg: 85, min: 80, max: 90, solarOff: { n: 1, avg: 90, min: 90, max: 90 }, solarOn: { n: 1, avg: 80, min: 80, max: 80 } });
        expect(h.temps.air).toEqual({ n: 2, avg: 71, min: 70, max: 72 });
        expect(h.temps.water2).toBeUndefined();               // missing is missing, never 0
        // the state seen at a sample is credited the time since the sample before
        expect(h.on).toEqual({ body1: 10, solar: 20 });
    });
    it('splits only the sensors whose reading depends on a state', () => {
        const s = sample({ flow: true, solarOn: false });
        expect(splitOf('water2', s)).toBe('flow');
        expect(splitOf('solar2', s)).toBe('solarOff');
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
        expect(ev[0]).toEqual({ t: new Date(T).toISOString(), ev: 'start' });
        expect(ev[1]).toEqual({ t: new Date(T + 10000).toISOString(), k: 'pump50.r1', on: false });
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
        expect(ev.filter(e => e.ev === 'start')[1]).toEqual({ t: new Date(T + 600000).toISOString(), ev: 'start', lastAlive: new Date(T + 20000).toISOString() });
        expect(ev.find(e => e.k === 'circuit3')).toEqual({ t: new Date(T + 600000).toISOString(), k: 'circuit3', on: true, atStart: true });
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
    it('gives the bench the time solar ran and the solar sensor while solar was off, from the hour or the rebuilt lines', () => {
        const d = tmpDir();
        fs.writeFileSync(path.join(d, 'sensorHistoryHourly.jsonl'), [
            { t: T, n: 4, solar: 90, solarHi: 93 },
            { t: T + H, n: 360, solar: 85, v: 2, temps: { solar: { n: 360, avg: 85, min: 80, max: 90, solarOff: { n: 60, avg: 88, min: 86, max: 90 } } }, on: { solar: 3000 } }
        ].map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(path.join(d, 'conditionEvents.backfill.jsonl'), JSON.stringify({ t: new Date(T + 40 * 60000).toISOString(), k: 'solar', on: true, src: 'solarLog' }) + '\n');
        const rows = new SensorHistory(() => d).benchHours(0, Infinity);
        expect(rows[0]).toEqual({ t: T, n: 4, solar: 90, solarHi: 93, solarRunSec: 1200 });
        expect(rows[1]).toEqual({ t: T + H, n: 360, solar: 85, solarRunSec: 3000, solarIdle: 88 });
    });
    it('rounds the hour line', () => {
        const h = hourLine({ t: T, n: 1, sec: 9.6, temps: { air: { n: 3, sum: 211.333, min: 70.111, max: 71.006 } }, on: {}, speed: {}, wh: {}, chlor: {} });
        expect(h).toEqual({ t: T, n: 1, air: 70.44, v: 2, sec: 10, temps: { air: { n: 3, avg: 70.44, min: 70.11, max: 71.01 } } });
    });
});
