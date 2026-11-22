// The solar sensor as the sun term (sun 'solarTemp'): the rows carry the sensor and the pool's air sensor; the term is the sensor's warmth over the
// air (the station's air when the pool's is missing), never below 0; a forecast uses the forecast sun; a synthetic pool burning by that warmth gives
// its coefficients back; with no sensor log the model falls back to the 14-day average; the comparisons see solar-45 against sun-45.
import { describe, expect, it } from 'vitest';
import { BenchHour, BenchVariant, buildHourlyInputs, DAY_MS, DEFAULT_VARIANTS, fitVariant, HOUR_MS, Interval, projectLoss, SOLAR_F_PER_WM2, SOLAR_TEMP_SCALE, sunTerm } from '../src/AutoSwgBenchModel';
import { oneChange } from '../src/AutoSwgBenchCompare';

const T = Date.UTC(2026, 10, 1);
const src = (solarTemp: any[]) => ({ gallons: 12000, cellLbsPerDay: 1, outputHours: [], swgEntries: [], chlorine: [], weather: [], waterTemp: [], pump: [], salt: [], solarTemp });

describe('the solar sensor term', () => {
    it('the rows carry the sensor by the hour it started', () => {
        const rows = buildHourlyInputs(src([{ t: T, solar: 95, solarHi: 99, air: 80 }, { t: T + HOUR_MS, solar: 70 }]), T, T + 3 * HOUR_MS);
        expect(rows.map(r => [r.solarT, r.solarTHi, r.airLocal])).toEqual([[95, 99, 80], [70, undefined, undefined], [undefined, undefined, undefined]]);
    });
    it('is the warmth over the air, never below 0, scaled; the station air stands in; a forecast uses the forecast sun', () => {
        const r = (x: Partial<BenchHour>): BenchHour => Object.assign({ t: T, gen: 0, genFrom: 'none', frac: 0.5, clear: 800 }, x) as BenchHour;
        expect(sunTerm(r({ solarT: 95, airLocal: 80, air: 70 }), 'solarTemp')).toBe(15 * SOLAR_TEMP_SCALE);
        expect(sunTerm(r({ solarT: 95, air: 70 }), 'solarTemp')).toBe(25 * SOLAR_TEMP_SCALE);
        expect(sunTerm(r({ solarT: 75, airLocal: 80 }), 'solarTemp')).toBe(0);
        expect(sunTerm(r({ airLocal: 80 }), 'solarTemp')).toBeUndefined();
        expect(sunTerm(r({ solarT: 95, airLocal: 80 }), 'solarTemp', 0.5)).toBeCloseTo(800 * 0.5 * SOLAR_F_PER_WM2 * SOLAR_TEMP_SCALE, 6);
    });
});

function synthetic(a: number, b: number, withLog = true) {
    const rows: BenchHour[] = [];
    for (let h = 1; h <= 60 * 24; h++) {
        const t = T + h * HOUR_MS, hod = (h - 1) % 24;
        const warm = hod >= 7 && hod < 18 ? 10 * Math.sin(Math.PI * (hod - 7 + 0.5) / 11) * (0.4 + 0.6 * Math.abs(Math.sin(h / 41))) : 0;
        const r: BenchHour = { t, gen: hod >= 9 && hod < 16 ? 0.25 : 0, genFrom: 'log', frac: 1, clear: hod >= 7 && hod < 18 ? 700 : 0, airLocal: 75 };
        if (withLog) r.solarT = 75 + warm;
        rows.push(r);
    }
    const cya = [{ t: T - DAY_MS, ppm: 50 }];
    let fc = 8;
    const readings = [{ t: T, fc }];
    for (const r of rows) {
        fc = fc + r.gen - (a * (withLog ? (r.solarT! - 75) : 0) * SOLAR_TEMP_SCALE / 1000 + b / 24);
        if (((r.t - T) / HOUR_MS) % 60 === 0) readings.push({ t: r.t, fc });
    }
    const intervals: Interval[] = [];
    for (let k = 0; k + 1 < readings.length; k++) {
        const g = rows.filter(r => r.t > readings[k].t && r.t <= readings[k + 1].t).reduce((s, r) => s + r.gen, 0);
        intervals.push({ t1: readings[k].t, f1: readings[k].fc, t2: readings[k + 1].t, f2: readings[k + 1].fc, gen: g });
    }
    return { rows, cya, readings, intervals };
}
const v: BenchVariant = { id: 's', version: 1, kind: 'model', sun: 'solarTemp', fcTerm: 'none', fitDays: 60, ridge: 1e-6, fcPath: 'model' };

describe('a model on the solar sensor', () => {
    it('gives back a known burn by the sensor\'s warmth', () => {
        const p = synthetic(0.12, 0.5);
        const fit = fitVariant(v, p.intervals, p.rows, p.cya, p.readings[p.readings.length - 1].t)!;
        expect(fit.fallback).toBeUndefined();
        expect(fit.a).toBeCloseTo(0.12, 3);
        expect(fit.b).toBeCloseTo(0.5, 2);
        const iv = p.intervals[p.intervals.length - 1];
        const f = fitVariant(v, p.intervals, p.rows, p.cya, iv.t1)!;
        expect(Math.abs(iv.f1 + iv.gen - projectLoss(v, f, p.rows, p.cya, iv.t1, iv.t1, iv.f1, iv.t2)! - iv.f2)).toBeLessThan(0.02);
    });
    it('without the sensor log it falls back to the 14-day average', () => {
        const p = synthetic(0.12, 0.5, false);
        expect(fitVariant(v, p.intervals, p.rows, p.cya, p.readings[p.readings.length - 1].t)!.fallback).toBe('plain14');
    });
    it('solar-45 and solar-cya-45 differ from sun-45 and sun-cya-45 in the sun source only', () => {
        const ids = ['sun-45', 'solar-45', 'sun-cya-45', 'solar-cya-45'];
        const pairs = oneChange(DEFAULT_VARIANTS.filter(x => ids.includes(x.id)).map(def => ({ def, rows: [] })), 'sun-cya-30').map(p => [p.base.id, p.other.id, p.change.text]);
        expect(pairs).toEqual(expect.arrayContaining([['sun-45', 'solar-45', 'the solar sensor instead of pool sun'], ['sun-cya-45', 'solar-cya-45', 'the solar sensor instead of pool sun']]));
    });
});
