// SWG Assist Model Bench, 2026-12-05: level readings in the water log fit the evaporation scale (dry stretches) and the rain factor (wet stretches),
// the rain factor counts in the balance, the storm runoff and the forecast, and a path uses only the readings known at its moment. Found on the
// 2026-11-20 to 12-05 trip: the pool came back 1 to 1.5 in higher with 1.77 in at the gauge, which today's numbers alone could not place between
// evaporation and runoff. Synthetic pools only.
import { describe, expect, it } from 'vitest';
import { BenchHour, DAY_MS, HOUR_MS } from '../src/AutoSwgBenchModel';
import {
    effectiveWaterSettings, fitWaterFromLevels, FIT_MIN_EVAP_IN, normalizeWaterEvent, normalizeWaterSettings, waterBalance, waterCalibration, WaterEvent
} from '../src/AutoSwgBenchWater';
import { cyaPath, normalizeCyaSettings } from '../src/AutoSwgBenchCya';
import { forecastFor } from '../src/AutoSwgBenchForecast';

const T0 = Date.UTC(2026, 10, 1);
const day = (d: number) => T0 + d * DAY_MS;
const D = 51;
// Warm water under drier air: the formula evaporates about 0.2 in a day. Rain on the given days (inches spread over 4 hours at noon).
function rows(days: number, rainDays: { [d: number]: number } = {}): BenchHour[] {
    const out: BenchHour[] = [];
    for (let t = T0 + HOUR_MS, i = 0; t <= day(days); t += HOUR_MS, i++) {
        const r: any = { t: t, gen: 0, genFrom: 'none', frac: 1, clear: 0, sun: 0, rain: 0, temp: 78, air: 74, rh: 70, wind: 2 };
        const d = Math.floor((t - T0 - 1) / DAY_MS), h = Math.floor(((t - T0 - 1) % DAY_MS) / HOUR_MS);
        if (rainDays[d] && h >= 12 && h < 16) r.rain = rainDays[d] / 4;
        out.push(r);
    }
    return out;
}
// Readings of the level a pool with these true numbers would show, at the ends of the given days.
function readings(r: BenchHour[], trueEvap: number, trueRain: number, atDays: number[], events: WaterEvent[] = [], offset = 0): WaterEvent[] {
    const b = waterBalance(r, D, { evapScale: trueEvap, rainFactor: trueRain }, events, { spillInches: Infinity });
    return atDays.map(d => { const i = b.t.indexOf(day(d)); return { t: day(d), kind: 'level' as const, level: Math.round((b.level[i] + offset) * 100) / 100 }; });
}

describe('level readings in the water log', () => {
    it('are kept with a signed reading against the mark (0 is a reading)', () => {
        expect(normalizeWaterEvent({ t: day(1), kind: 'level', level: 0 })!.level).toBe(0);
        expect(normalizeWaterEvent({ t: day(1), kind: 'level', level: -2.25 })!.level).toBe(-2.25);
        expect(normalizeWaterEvent({ t: day(1), kind: 'level', level: '1.5' })!.level).toBe(1.5);
        expect(normalizeWaterEvent({ t: day(1), kind: 'level' })).toBeUndefined();
        expect(normalizeWaterEvent({ t: day(1), kind: 'level', level: 40 })).toBeUndefined();
        expect(normalizeWaterEvent({ t: day(1), kind: 'level', level: 1 })!.inches).toBeUndefined();
    });
    // 2026-12-06: the level ran from the first row, a year back, and a rain factor of 1.18 moved it 1.9 in; it now restarts at each reading
    it('reset the level to the reading, against the mark, and the changes after it count from there', () => {
        const r = rows(3, { 1: 1 });
        const a = waterBalance(r, D, normalizeWaterSettings({}), []);
        const b = waterBalance(r, D, normalizeWaterSettings({}), [{ t: day(1), kind: 'level', level: 3 }]);
        const i1 = b.t.indexOf(day(1)), last = b.level.length - 1;
        expect(b.level[i1]).toBe(3);
        expect(b.anchoredAt).toBe(day(1));
        expect(a.anchoredAt).toBeUndefined();
        expect(b.level[last] - b.level[i1]).toBeCloseTo(a.level[last] - a.level[i1], 2);
        // the concentration hardly moves (the volume the rain mixes into is 3 in deeper)
        expect(b.logConc[last]).toBeCloseTo(a.logConc[last], 2);
    });
    it('keep the level from drifting with the rain factor before the reading', () => {
        const r = rows(20, { 2: 3, 4: 2 });
        const lv: WaterEvent[] = [{ t: day(10), kind: 'level', level: 0.5 }];
        const one = waterBalance(r, D, { evapScale: 1, rainFactor: 1 }, lv, { spillInches: 5 });
        const more = waterBalance(r, D, { evapScale: 1, rainFactor: 1.5 }, lv, { spillInches: 5 });
        const i = one.t.indexOf(day(10));
        expect(more.level[i - 1]).toBeGreaterThan(one.level[i - 1] + 1);     // before the reading the rain factor moves it
        expect(more.level[one.level.length - 1]).toBeCloseTo(one.level[one.level.length - 1], 9);   // no rain after: the same from the reading on
    });
    it('take water removed just before the reading as already in the reading, and water removed after it off the reading', () => {
        const r = rows(3);
        const ev: WaterEvent[] = [{ t: day(1) - 5 * 60000, kind: 'remove', inches: 1 }, { t: day(1), kind: 'level', level: 0 }, { t: day(1) + 9 * HOUR_MS, kind: 'remove', inches: 0.75 }];
        const b = waterBalance(r, D, { evapScale: 0, rainFactor: 1 }, ev);
        expect(b.level[b.t.indexOf(day(1))]).toBe(0);
        expect(b.level[b.level.length - 1]).toBeCloseTo(-0.75, 9);
        expect(b.events.map(e => e.kind)).toEqual(['remove', 'remove']);
    });
});

describe('the rain factor', () => {
    it('defaults to 1 and is kept within 0.5 to 3', () => {
        expect(normalizeWaterSettings({}).rainFactor).toBe(1);
        expect(normalizeWaterSettings({}).fitFromLevels).toBe(true);
        expect(normalizeWaterSettings({ rainFactor: 9 }).rainFactor).toBe(3);
        expect(normalizeWaterSettings({ rainFactor: 0.1 }).rainFactor).toBe(0.5);
        expect(normalizeWaterSettings({ fitFromLevels: false }).fitFromLevels).toBe(false);
    });
    it('scales the rain that reaches the pool, in the level and the dilution', () => {
        const r = rows(3, { 1: 1 });
        const b = waterBalance(r, D, { evapScale: 0, rainFactor: 1.5 });
        expect(b.level[b.level.length - 1]).toBeCloseTo(1.5, 6);
        expect(Math.exp(b.logConc[b.logConc.length - 1])).toBeCloseTo(D / (D + 1.5), 4);
    });
    it('counts in the forecast\'s dilution, not in its rain', () => {
        const snap: any = { t: day(0), hours: [[day(0) + HOUR_MS, 0, 1, 74, 100, 0]] };
        const one = forecastFor(snap, undefined, D, 74, 1, 1)!.hours!.get(day(0) + HOUR_MS)!;
        const two = forecastFor(snap, undefined, D, 74, 1, 2)!.hours!.get(day(0) + HOUR_MS)!;
        expect(one.rain).toBe(1); expect(two.rain).toBe(1);
        expect(two.dil).toBeCloseTo(D / (D + 2), 6);
        expect(one.dil).toBeCloseTo(D / (D + 1), 6);
    });
});

describe('fitting from level readings', () => {
    it('finds the evaporation scale from dry stretches and then the rain factor from wet ones', () => {
        const r = rows(20, { 10: 1.2, 11: 0.8 });
        const cal = waterCalibration(r, D);
        const lv = readings(r, 0.8, 1.6, [2, 6, 9, 13]);    // 2-6 and 6-9 dry, 9-13 wet
        const fit = fitWaterFromLevels(cal, lv, day(20), normalizeWaterSettings({}));
        expect(fit.pairs.map(p => p.kind)).toEqual(['dry', 'dry', 'wet']);
        expect(fit.evapScale).toBeCloseTo(0.8, 1);
        expect(fit.rainFactor).toBeCloseTo(1.6, 1);
        expect(fit.dry).toBe(2); expect(fit.wet).toBe(1);
    });
    it('takes the water logged added or removed out of the change', () => {
        const r = rows(20, { 10: 2 });
        const cal = waterCalibration(r, D);
        const logged: WaterEvent[] = [{ t: day(4), kind: 'remove', inches: 1 }, { t: day(11) + 5 * HOUR_MS, kind: 'add', inches: 0.5 }];
        const lv = readings(r, 1.2, 1.3, [2, 8, 9, 14], logged);
        const fit = fitWaterFromLevels(cal, lv.concat(logged), day(20), normalizeWaterSettings({}));
        expect(fit.evapScale).toBeCloseTo(1.2, 1);
        expect(fit.rainFactor).toBeCloseTo(1.3, 1);
    });
    it('the mark does not matter, only the changes', () => {
        const r = rows(20, { 10: 1.5 });
        const cal = waterCalibration(r, D);
        const a = fitWaterFromLevels(cal, readings(r, 1, 1.4, [2, 8, 13]), day(20), normalizeWaterSettings({}));
        const b = fitWaterFromLevels(cal, readings(r, 1, 1.4, [2, 8, 13], [], -3.2), day(20), normalizeWaterSettings({}));
        expect(b.evapScale).toBeCloseTo(a.evapScale!, 2);
        expect(b.rainFactor).toBeCloseTo(a.rainFactor!, 2);
    });
    it('fits nothing from too little: a single reading, or a short dry stretch; the wet stretch then uses the entered evaporation', () => {
        const r = rows(20, { 10: 1.5 });
        const cal = waterCalibration(r, D);
        expect(fitWaterFromLevels(cal, readings(r, 1, 1, [5]), day(20), normalizeWaterSettings({})).pairs.length).toBe(0);
        const shortDry = readings(r, 1, 1.5, [8, 8.75]);    // 18 hours of dry: under FIT_MIN_EVAP_IN of evaporation
        const pair = fitWaterFromLevels(cal, shortDry, day(20), normalizeWaterSettings({})).pairs[0];
        expect(pair.evap).toBeLessThan(FIT_MIN_EVAP_IN);
        const wetOnly = readings(r, 0.7, 1.5, [9, 13]);
        const f = fitWaterFromLevels(cal, wetOnly, day(20), normalizeWaterSettings({ evapScale: 0.7 }));
        expect(f.evapScale).toBeUndefined();
        expect(f.rainFactor).toBeCloseTo(1.5, 1);
    });
    it('uses only the readings known at asOf', () => {
        const r = rows(20, { 10: 1.5 });
        const cal = waterCalibration(r, D);
        const lv = readings(r, 1, 1.5, [2, 8, 13]);
        expect(fitWaterFromLevels(cal, lv, day(9), normalizeWaterSettings({})).rainFactor).toBeUndefined();
        expect(fitWaterFromLevels(cal, lv, day(13), normalizeWaterSettings({})).rainFactor).toBeCloseTo(1.5, 1);
    });
    it('the fitted values replace the entered ones only with fitFromLevels on', () => {
        const fit: any = { evapScale: 0.6, rainFactor: 1.7, dry: 1, wet: 1, pairs: [] };
        const on = effectiveWaterSettings(normalizeWaterSettings({ evapScale: 1, rainFactor: 1.2 }), fit);
        expect(on.evapScale).toBe(0.6); expect(on.rainFactor).toBe(1.7);
        const off = effectiveWaterSettings(normalizeWaterSettings({ evapScale: 1, rainFactor: 1.2, fitFromLevels: false }), fit);
        expect(off.evapScale).toBe(1); expect(off.rainFactor).toBe(1.2);
        expect(effectiveWaterSettings(normalizeWaterSettings({}), undefined).rainFactor).toBe(1);
    });
});

describe('the CYA path with level readings', () => {
    it('uses the fit known at its moment for the balance', () => {
        const r = rows(20, { 10: 1.5 });
        const lv = readings(r, 1, 1.5, [2, 8, 13]);
        const water = { depth: D, settings: normalizeWaterSettings({}), events: lv, spillInches: Infinity, calibration: () => waterCalibration(r, D) };
        const tests = [{ t: day(1), ppm: 60 }];
        const early = cyaPath(tests, [], r, normalizeCyaSettings({}), day(9), { water: water });
        const late = cyaPath(tests, [], r, normalizeCyaSettings({}), day(14), { water: water });
        expect(early.waterSettings!.rainFactor).toBe(1);
        expect(late.waterSettings!.rainFactor).toBeCloseTo(1.5, 1);
        // the late path dilutes the storm by more: CYA after it is lower
        expect(late.at(day(12))).toBeLessThan(early.at(day(12)));
    });
});
