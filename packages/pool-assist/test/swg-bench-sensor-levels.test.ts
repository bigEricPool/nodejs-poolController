// SWG Assist Model Bench, 2026-12-06: the level sensor's daily levels (njsPC source.level.daily) beside the water log's own level readings.
// They reset the balance like a reading, feed the evaporation and rain fit (thinned, and not when their readings spread too much), are dropped
// when far from the balance's level, and never replace a reading of your own on the same day. Synthetic pools only.
import { describe, expect, it } from 'vitest';
import { BenchHour, DAY_MS, HOUR_MS } from '../src/AutoSwgBenchModel';
import {
    fitWaterFromLevels, gateSensorLevels, normalizeWaterSettings, SensorLevel, sensorLevelEvents, waterBalance, waterCalibration, WaterEvent
} from '../src/AutoSwgBenchWater';

const T0 = Date.UTC(2026, 10, 1);
const day = (d: number) => T0 + d * DAY_MS;
const D = 51;
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
function rows(days: number, rainDays: { [d: number]: number } = {}): BenchHour[] {
    const out: BenchHour[] = [];
    for (let t = T0 + HOUR_MS; t <= day(days); t += HOUR_MS) {
        const r: any = { t: t, gen: 0, genFrom: 'none', frac: 1, clear: 0, sun: 0, rain: 0, temp: 78, air: 74, rh: 70, wind: 2 };
        const d = Math.floor((t - T0 - 1) / DAY_MS), h = Math.floor(((t - T0 - 1) % DAY_MS) / HOUR_MS);
        if (rainDays[d] && h >= 12 && h < 16) r.rain = rainDays[d] / 4;
        out.push(r);
    }
    return out;
}
// What the sensor would report each morning (06:00) for a pool with these true numbers, starting at `start` inches against the mark.
function sensorDays(r: BenchHour[], trueEvap: number, trueRain: number, days: number[], start = 0, noise: (d: number) => number = () => 0): SensorLevel[] {
    const b = waterBalance(r, D, { evapScale: trueEvap, rainFactor: trueRain }, [], { spillInches: Infinity, startLevel: start });
    return days.map(d => { const t = day(d) + 6 * HOUR_MS, i = b.t.indexOf(t); return { t: t, level: Math.round((b.level[i] + noise(d)) * 1000) / 1000, units: 'in', n: 10, spreadMm: 2, sig: 'p1r1 v1d0' }; });
}

describe('the sensor\'s daily levels as level entries', () => {
    const s = normalizeWaterSettings({});
    it('defaults: on, 0.25 in fit spread, 1.5 in gate, 2 days between sensor levels in the fit', () => {
        expect([s.useSensorLevels, s.sensorFitSpreadIn, s.sensorGateIn, s.sensorFitMinDays]).toEqual([true, 0.25, 1.5, 2]);
        expect(normalizeWaterSettings({ sensorGateIn: 0, sensorFitMinDays: 99, useSensorLevels: false })).toMatchObject({ sensorGateIn: 0.1, sensorFitMinDays: 14, useSensorLevels: false });
    });
    it('uses the corrected level, in inches, keeps the session time, and passes n, spread and signature through', () => {
        const ev = sensorLevelEvents([{ t: day(3) + 6 * HOUR_MS, level: -10, refLevel: -8.5, units: 'mm', n: 10, spreadMm: 3, sig: 'p1r0' }], [], s, day(10), utcDay);
        expect(ev).toEqual([{ id: `sensor-${day(3) + 6 * HOUR_MS}`, t: day(3) + 6 * HOUR_MS, kind: 'level', level: -0.33, source: 'sensor', n: 10, spreadIn: 0.12, sig: 'p1r0' }]);
    });
    it('your own reading wins on its day; none ahead of now, none implausible, none when turned off', () => {
        const own: WaterEvent[] = [{ t: day(2) + 18 * HOUR_MS, kind: 'level', level: 0.5 }, { t: day(4), kind: 'add', inches: 1 }];
        const sensor: SensorLevel[] = [2, 3, 4].map(d => ({ t: day(d) + 6 * HOUR_MS, level: 0.4 }));
        expect(sensorLevelEvents(sensor, own, s, day(10), utcDay).map(e => e.t)).toEqual([day(3) + 6 * HOUR_MS, day(4) + 6 * HOUR_MS]);
        expect(sensorLevelEvents([{ t: day(10) + HOUR_MS, level: 0 }], [], s, day(10), utcDay)).toEqual([]);
        expect(sensorLevelEvents([{ t: day(1), level: 40 }], [], s, day(10), utcDay)).toEqual([]);
        expect(sensorLevelEvents(sensor, [], normalizeWaterSettings({ useSensorLevels: false }), day(10), utcDay)).toEqual([]);
    });
    it('marks a level whose readings spread too much as not for fitting', () => {
        const ev = sensorLevelEvents([{ t: day(1), level: 0, spreadMm: 10 }], [], s, day(10), utcDay);
        expect(ev[0]).toMatchObject({ spreadIn: 0.39, noFit: true });
    });
});

describe('the sensor\'s levels in the balance', () => {
    it('reset the level like a reading of yours, and the balance says which one it was', () => {
        const r = rows(6);
        const own: WaterEvent[] = [{ t: day(1), kind: 'level', level: 0.2 }];
        const sensor = sensorLevelEvents([{ t: day(3), level: -0.75, units: 'in' }], own, normalizeWaterSettings({}), day(6), utcDay);
        const b = waterBalance(r, D, { evapScale: 1, rainFactor: 1 }, own.concat(sensor));
        expect(b.anchoredAt).toBe(day(3));
        expect(b.anchoredBy).toBe('sensor');
        expect(b.level[b.t.indexOf(day(3))]).toBeCloseTo(-0.75, 5);
        expect(waterBalance(r, D, { evapScale: 1, rainFactor: 1 }, own).anchoredBy).toBe('reading');
    });
    it('a level far from the balance is dropped; one close to it, or before any anchor, is kept', () => {
        const r = rows(8);
        const s = normalizeWaterSettings({});
        const own: WaterEvent[] = [{ t: day(1), kind: 'level', level: 0 }];
        const sensor = sensorLevelEvents(sensorDays(r, 1, 1, [2, 3, 4, 5]).map((x, i) => i === 2 ? Object.assign({}, x, { level: x.level + 3 }) : x), own, s, day(8), utcDay);
        const g = gateSensorLevels(r, D, s, own.concat(sensor));
        expect(g.dropped.map(x => x.t)).toEqual([day(4) + 6 * HOUR_MS]);
        expect(g.dropped[0].level - g.dropped[0].predicted).toBeGreaterThan(2.5);
        expect(g.events.filter(e => e.source === 'sensor').length).toBe(3);
        // no reading of yours yet: the first sensor level starts the mark frame, then the gate applies from there
        const g2 = gateSensorLevels(r, D, s, sensorLevelEvents([{ t: day(2), level: 5 }, { t: day(3), level: 4.8 }, { t: day(4), level: 9 }], [], s, day(8), utcDay));
        expect(g2.dropped.map(x => x.t)).toEqual([day(4)]);
        // a wide spread widens the gate (3 x spread)
        const wide = sensorLevelEvents([{ t: day(2), level: 0 }, { t: day(3), level: 1.9, spreadMm: 20 }], [], s, day(8), utcDay);
        expect(gateSensorLevels(r, D, s, wide).dropped).toEqual([]);
        // a storm's rise is not dropped: the balance rose with the rain too
        const wet = rows(8, { 3: 2.5 });
        const storm = sensorLevelEvents(sensorDays(wet, 1, 1.4, [2, 3, 4]), [], s, day(8), utcDay);
        expect(gateSensorLevels(wet, D, s, storm).dropped).toEqual([]);
    });
    it('the gate depends only on what came before, so a newer level never changes an older one\'s fate', () => {
        const r = rows(8);
        const s = normalizeWaterSettings({});
        const lv = sensorLevelEvents(sensorDays(r, 1, 1, [2, 3, 4, 5]), [], s, day(8), utcDay);
        const a = gateSensorLevels(r, D, s, lv.slice(0, 3));
        const b = gateSensorLevels(r, D, s, lv.concat([{ t: day(6), kind: 'level', level: 20, source: 'sensor' }]));
        expect(b.events.slice(0, 3)).toEqual(a.events);
        expect(b.dropped.map(x => x.t)).toEqual([day(6)]);
    });
});

describe('the sensor\'s levels in the fit', () => {
    it('fit the evaporation and the rain factor from daily levels, thinned to stretches of at least two days', () => {
        const r = rows(30, { 15: 1.2, 16: 0.8 });
        const cal = waterCalibration(r, D);
        const s = normalizeWaterSettings({});
        const daily = sensorLevelEvents(sensorDays(r, 0.8, 1.6, Array.from({ length: 28 }, (_, i) => i + 1)), [], s, day(30), utcDay);
        const fit = fitWaterFromLevels(cal, daily, day(30), s);
        expect(fit.pairs.every(p => p.t2 - p.t1 >= 2 * DAY_MS)).toBe(true);
        expect(fit.evapScale).toBeCloseTo(0.8, 1);
        expect(fit.rainFactor).toBeCloseTo(1.6, 1);
        const every = fitWaterFromLevels(cal, daily, day(30), normalizeWaterSettings({ sensorFitMinDays: 0 }));
        expect(every.pairs.length).toBeGreaterThan(fit.pairs.length);
    });
    it('averages out sensor noise over the dry stretches', () => {
        const r = rows(30);
        const cal = waterCalibration(r, D);
        const s = normalizeWaterSettings({});
        const noise = (d: number) => [0.06, -0.05, 0.03, -0.07, 0.02, 0.05, -0.04][d % 7];
        const daily = sensorLevelEvents(sensorDays(r, 1.1, 1, Array.from({ length: 28 }, (_, i) => i + 1), 0, noise), [], s, day(30), utcDay);
        expect(fitWaterFromLevels(cal, daily, day(30), s).evapScale).toBeCloseTo(1.1, 1);
    });
    it('leaves out a level too spread to trust, but a reading of yours next to a sensor level still pairs', () => {
        const r = rows(20);
        const cal = waterCalibration(r, D);
        const s = normalizeWaterSettings({});
        const sd = sensorDays(r, 1, 1, [4, 8, 12]);
        sd[1].spreadMm = 15;
        const sensor = sensorLevelEvents(sd, [], s, day(20), utcDay);
        const own: WaterEvent[] = [{ t: day(5), kind: 'level', level: sd[0].level - 0.2 }];
        const fit = fitWaterFromLevels(cal, sensor.concat(own), day(20), s);
        expect(fit.pairs.map(p => [p.t1, p.t2])).toEqual([[sd[0].t, day(5)], [day(5), sd[2].t]]);
    });
});
