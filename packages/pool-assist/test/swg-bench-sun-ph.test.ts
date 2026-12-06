// The sun-alone and pH terms (fcTerm 'none', ph: true; from the 2026-11-22 multiple regression): a synthetic pool whose burn is
// a x sun/1000 + b/24 + c x (pH - 7.8)/24 an hour must give back a, b and c; the hour's pH is the newest test before it; a forecast holds the pH
// known at asOf; the comparisons see the two new models as one-setting changes.
import { describe, expect, it } from 'vitest';
import { BenchHour, BenchVariant, buildHourlyInputs, DAY_MS, DEFAULT_VARIANTS, extendRows, fitVariant, HOUR_MS, Interval, PH_REF, phBetween, projectLoss } from '../src/AutoSwgBenchModel';
import { oneChange } from '../src/AutoSwgBenchCompare';

function synthetic(a: number, b: number, c: number) {
    const start = Date.UTC(2026, 3, 1);
    const rows: BenchHour[] = [];
    for (let h = 1; h <= 60 * 24; h++) {
        const t = start + h * HOUR_MS;
        const hod = (h - 1) % 24;
        const sun = hod >= 6 && hod < 18 ? 900 * Math.sin(Math.PI * (hod - 6 + 0.5) / 12) * (0.6 + 0.4 * Math.abs(Math.sin(h / 37))) : 0;
        // pH tests every 3 days, swinging 7.4 to 8.2 (acid now and then)
        const ph = 7.8 + 0.4 * Math.sin(Math.floor(h / 72) * 1.3);
        rows.push({ t: t, gen: hod >= 9 && hod < 16 ? 0.25 : 0, genFrom: 'log', sun: sun, frac: 1, clear: sun > 0 ? 1000 : 0, ph: ph });
    }
    const cya = [{ t: start - DAY_MS, ppm: 50 }];
    let fc = 8;
    const readings: { t: number; fc: number }[] = [{ t: start, fc: fc }];
    for (const r of rows) {
        fc = fc + r.gen - (a * r.sun / 1000 + b / 24 + c * (r.ph - PH_REF) / 24);
        if (((r.t - start) / HOUR_MS) % 60 === 0) readings.push({ t: r.t, fc: fc });
    }
    const intervals: Interval[] = [];
    for (let k = 0; k + 1 < readings.length; k++) {
        const g = rows.filter(r => r.t > readings[k].t && r.t <= readings[k + 1].t).reduce((s, r) => s + r.gen, 0);
        intervals.push({ t1: readings[k].t, f1: readings[k].fc, t2: readings[k + 1].t, f2: readings[k + 1].fc, gen: g });
    }
    return { rows, cya, readings, intervals };
}
const v: BenchVariant = { id: 'p', version: 1, kind: 'model', sun: 'pool', fcTerm: 'none', ph: true, fitDays: 60, ridge: 1e-6, fcPath: 'model' };

describe('sun alone plus pH', () => {
    it('gives back a known sun, flat and pH burn, and projects the next test', () => {
        const p = synthetic(0.09, 0.6, 1.2);
        const fit = fitVariant(v, p.intervals, p.rows, p.cya, p.readings[p.readings.length - 1].t)!;
        expect(fit.fallback).toBeUndefined();
        expect(fit.a).toBeCloseTo(0.09, 3);
        expect(fit.b).toBeCloseTo(0.6, 2);
        expect(fit.b3).toBeCloseTo(1.2, 2);
        const k = p.readings.length - 2, iv = p.intervals[k];
        const f = fitVariant(v, p.intervals, p.rows, p.cya, iv.t1)!;
        expect(Math.abs(iv.f1 + iv.gen - projectLoss(v, f, p.rows, p.cya, iv.t1, iv.t1, iv.f1, iv.t2)! - iv.f2)).toBeLessThan(0.02);
    });
    it('without the pH term, the pH burn is missed', () => {
        const p = synthetic(0.09, 0.6, 1.2);
        const nv = Object.assign({}, v, { ph: undefined });
        const fit = fitVariant(nv, p.intervals, p.rows, p.cya, p.readings[p.readings.length - 1].t)!;
        expect(fit.b3).toBeUndefined();
        const sse = (vv: BenchVariant) => p.intervals.slice(5).reduce((s, iv) => { const f = fitVariant(vv, p.intervals, p.rows, p.cya, iv.t1)!; const e = iv.f1 + iv.gen - projectLoss(vv, f, p.rows, p.cya, iv.t1, iv.t1, iv.f1, iv.t2)! - iv.f2; return s + e * e; }, 0);
        expect(sse(nv)).toBeGreaterThan(10 * sse(v));
    });
    it('a forecast holds the pH known at asOf; a nowcast uses each hour\'s', () => {
        const p = synthetic(0.09, 0.6, 1.2);
        const fit = { a: 0, b: 0, n: 10, b3: 1 };
        const t1 = p.readings[10].t, t2 = t1 + 6 * DAY_MS;
        const now = projectLoss(v, fit, p.rows, p.cya, t1, t1, 8, t2)!;
        expect(now).toBeCloseTo(phBetween(p.rows, t1, t2), 6);
        const held = p.rows.filter(r => r.t <= t1).pop()!.ph!;
        const fc = projectLoss(v, fit, p.rows, p.cya, t1, t1, 8, t2, 0.7)!;
        expect(fc).toBeCloseTo((held - PH_REF) * 6, 6);
    });
    it('the hour\'s pH is the newest test before its middle; rows carried ahead keep the last one', () => {
        const T = Date.UTC(2026, 10, 1);
        const rows = buildHourlyInputs({ gallons: 12000, cellLbsPerDay: 1, outputHours: [], swgEntries: [], chlorine: [], weather: [], waterTemp: [], pump: [], salt: [], ph: [{ t: T + 90 * 60000, v: 7.6 }, { t: T + 5 * HOUR_MS, v: 8.0 }] }, T, T + 8 * HOUR_MS);
        expect(rows.map(r => r.ph)).toEqual([undefined, 7.6, 7.6, 7.6, 7.6, 8.0, 8.0, 8.0]);
        expect(extendRows(rows, T + 10 * HOUR_MS).slice(-2).map(r => r.ph)).toEqual([8.0, 8.0]);
    });
});

describe('the new models in the comparisons', () => {
    it('sun-45 drops FC/CYA from sun-cya-45, and sun-ph-45 adds the pH term to sun-45', () => {
        const ids = ['sun-cya-45', 'sun-45', 'sun-ph-45'];
        const series = DEFAULT_VARIANTS.filter(x => ids.includes(x.id)).map(def => ({ def, rows: [] }));
        const pairs = oneChange(series, 'sun-cya-30').map(p => [p.base.id, p.other.id, p.change.text]);
        expect(pairs).toEqual(expect.arrayContaining([['sun-cya-45', 'sun-45', 'sun alone instead of sun x FC/CYA'], ['sun-45', 'sun-ph-45', 'with the pH term']]));
    });
});
