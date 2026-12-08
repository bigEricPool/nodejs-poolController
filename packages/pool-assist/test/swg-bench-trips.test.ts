// SWG Assist Model Bench: trips (2026-12-08). A gap longer than maxGapDays and up to tripGapDays is fitted as a long interval (counted by its share
// inside the window, never toward minIntervals) and scored apart on the trip view (controller/AutoSwgBenchModel.ts: fitVariant, isTripGap, tripSummary).
import { describe, expect, it } from 'vitest';
import {
    BenchHour, BenchVariant, DAY_MS, DEFAULT_SCORING, fitVariant, HOUR_MS, Interval, isTripGap, normalizeScoring, rowsWithTests, ScoreFlag, scoreFlags, tripSummary
} from '../src/AutoSwgBenchModel';

const T0 = Date.UTC(2026, 5, 1);
const day = (d: number) => T0 + d * DAY_MS;
// hourly rows with generation, pump time and sun on every hour (the sun 300-700 W/m2 by the day from 10:00 to 16:00 UTC)
function rows(days: number): BenchHour[] {
    const out: BenchHour[] = [];
    for (let t = T0 + HOUR_MS; t <= day(days); t += HOUR_MS) {
        const h = new Date(t - HOUR_MS).getUTCHours();
        const sun = 300 + 100 * ((Math.floor((t - HOUR_MS - T0) / DAY_MS) * 7) % 5);
        out.push({ t: t, gen: 0.05, genFrom: 'log', frac: 1, clear: h >= 10 && h < 16 ? 800 : 0, sun: h >= 10 && h < 16 ? sun : 0, pumpSec: 3600 });
    }
    return out;
}
const S = DEFAULT_SCORING;
const v: BenchVariant = { id: 'm', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 14, ridge: 0, fcPath: 'held', minIntervals: 5 };
const r = rows(60);
const cya = [{ t: day(0), ppm: 60 }];
// FC held at 6: loss = 25 x FC/CYA x S/1000 + 0.4 per day, plus `extra` ppm over the interval
const iv = (d1: number, d2: number, extra: number = 0): Interval => {
    let s = 0;
    for (const x of r) if (x.t > day(d1) && x.t <= day(d2)) s += 6 / 60 * x.sun / 1000;
    return { t1: day(d1), f1: 6, t2: day(d2), f2: 6, gen: 25 * s + 0.4 * (d2 - d1) + extra };
};
// the bench's skip for the fits: gaps longer than a trip are left out
const skipTrips = (x: Interval) => (x.t2 - x.t1) / DAY_MS > S.maxGapDays && !isTripGap((x.t2 - x.t1) / DAY_MS, S);

describe('a trip-length interval in the fits', () => {
    // a 15-day trip from day 20 to 35, then five 2-day intervals; the 14-day window at day 45 begins at day 31, inside the trip
    const ivs = [iv(10, 12), iv(12, 14), iv(14, 16), iv(16, 18), iv(18, 20), iv(20, 35), iv(35, 37), iv(37, 39), iv(39, 41), iv(41, 43), iv(43, 45)];
    it('is fitted when it begins before the window, and is counted apart', () => {
        const f = fitVariant(v, ivs, r, cya, day(45), skipTrips, S.maxGapDays)!;
        expect(f.fallback).toBeUndefined();
        expect(f.n).toBe(5);
        expect(f.nLong).toBe(1);
        expect(f.a).toBeCloseTo(25, 3);
        expect(f.b).toBeCloseTo(0.4, 3);
    });
    it('is left out as before when the bench does not ask for long intervals', () => {
        const f = fitVariant(v, ivs, r, cya, day(45))!;
        expect(f.n).toBe(5);
        expect(f.nLong).toBeUndefined();
    });
    it('never counts toward the fewest intervals to fit', () => {
        // four ordinary intervals and the trip: still the plain fallback
        const f = fitVariant(v, ivs.slice(0, -1), r, cya, day(43), skipTrips, S.maxGapDays)!;
        expect(f.fallback).toBe('plain14');
        expect(f.n).toBe(4);
    });
    it('counts by the share of it inside the window', () => {
        // the same trip 18 ppm off: it pulls the fit less when most of it lies before the window
        const off = ivs.map(x => x.t1 === day(20) ? Object.assign({}, x, { gen: x.gen + 18 }) : x);
        const err = (f: any) => Math.abs(f.b - 0.4) + Math.abs(f.a - 25) / 25;
        const mostlyOut = fitVariant(v, off, r, cya, day(45), skipTrips, S.maxGapDays)!;       // window from day 31: 4 of 15 days inside
        const allIn = fitVariant(Object.assign({}, v, { fitDays: 30 }), off, r, cya, day(45), skipTrips, S.maxGapDays)!;   // window from day 15
        expect(mostlyOut.nLong).toBe(1);
        expect(allIn.nLong).toBe(1);
        expect(err(mostlyOut)).toBeGreaterThan(0);
        expect(err(mostlyOut)).toBeLessThan(err(allIn));
    });
    it('leaves out a gap longer than a trip', () => {
        const long = [iv(1, 23)].concat(ivs.slice(6));
        const f = fitVariant(Object.assign({}, v, { fitDays: 60 }), long, r, cya, day(45), skipTrips, S.maxGapDays)!;
        expect(f.nLong).toBeUndefined();
        expect(f.n).toBe(5);
    });
});

describe('trip gaps and the trip view', () => {
    it('takes a trip as longer than maxGapDays and up to tripGapDays', () => {
        expect(isTripGap(10, S)).toBe(false);
        expect(isTripGap(10.5, S)).toBe(true);
        expect(isTripGap(21, S)).toBe(true);
        expect(isTripGap(21.5, S)).toBe(false);
        // tripGapDays at or below maxGapDays: no trips
        expect(isTripGap(12, normalizeScoring({ maxGapDays: 14, tripGapDays: 10 }))).toBe(false);
        expect(normalizeScoring({ tripGapDays: 90 }).tripGapDays).toBe(60);
    });
    it('lists every trip pair and counts the unflagged ones', () => {
        const rowsIn = [
            { t: day(5), t1: day(3), days: 2, f1: 8, test: 7, proj: 7.5, miss: -0.5 },
            { t: day(20), t1: day(5), days: 15, f1: 9, test: 16, proj: 10, miss: 6 },
            { t: day(40), t1: day(28), days: 12, f1: 9, test: 6, proj: 8, miss: -2 },
            { t: day(60), t1: day(48), days: 12, f1: 9, test: 8, proj: 9, miss: -1, fallback: true },
            { t: day(90), t1: day(65), days: 25, f1: 9, test: 8, proj: 9, miss: -1 }
        ];
        const flagsOf = (x: any): ScoreFlag[] => scoreFlags(x, S);
        const t = tripSummary(rowsIn, S, flagsOf);
        expect(t.nAll).toBe(3);
        expect(t.n).toBe(2);
        expect(t.pairs.map(p => p.t)).toEqual([day(20), day(40), day(60)]);
        expect(t.pairs[2].flags).toEqual(['fallback']);
        expect(t.pairs[0].flags).toBeUndefined();
        expect(t.mae).toBeCloseTo(4, 6);
        expect(t.bias).toBeCloseTo(2, 6);
        expect(t.worst).toBe(6);
    });
    it('has no figures with no fair trip', () => {
        const t = tripSummary([], S, () => []);
        expect(t).toEqual({ n: 0, nAll: 0, pairs: [] });
    });
});

describe('score rows whose test is gone (rowsWithTests)', () => {
    it('leaves out a row whose test was re-timed or deleted, and keeps rows older than the history or with no history', () => {
        const tests = [day(10), day(12), day(14)];
        const rows = [{ t: day(5) }, { t: day(10) }, { t: day(12) + 29000 }, { t: day(12) }, { t: day(13) }, { t: day(14) }, { t: day(20) }];
        expect(rowsWithTests(rows, tests).map(r => r.t)).toEqual([day(5), day(10), day(12), day(14)]);
        expect(rowsWithTests(rows, [])).toEqual(rows);
    });
});
