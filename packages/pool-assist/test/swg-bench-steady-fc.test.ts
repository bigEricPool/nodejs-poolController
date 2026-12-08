// SWG Assist Model Bench, 2026-12-08: a steady burn per ppm of FC (steadyFc). The 11-20 to 12-05 trip ran FC from 9 to 16 on a flat 18%, and every
// flat burn projected 22-24 against a test of 16. A synthetic pool whose burn is k x FC: the flat average must miss a long high-% gap the same way,
// and the per-FC average and model must not. The flat variants must not change.
import { describe, expect, it } from 'vitest';
import {
    BenchHour, BenchVariant, DAY_MS, DEFAULT_VARIANTS, fcDays, fitVariant, HOUR_MS, Interval, plainLoss, plainPath, plainRate, projectLoss, replayVariant,
    shortNameOf, windowFc
} from '../src/AutoSwgBenchModel';
import { DayModel, livePath } from '../src/AutoSwgBenchSim';
import { normalizeVariant } from '../src/AutoSwgBench';
import { changeText } from '../src/AutoSwgBenchCompare';

const T0 = Date.UTC(2026, 10, 1);
const day = (d: number) => T0 + d * DAY_MS;
const K = 0.05;           // the pool's burn per ppm of FC, a day
const LOW = 0.3, HIGH = 1.4;   // ppm a day made before the trip and on it (the Dec trip: 0.43 and 1.43)
const TRIP = 20;          // the trip starts on day 20 and lasts 15 days

// No sun: the burn is k x FC alone. The cell makes its ppm a day evenly over the hours.
function pool(): { rows: BenchHour[]; fc: (t: number) => number } {
    const rows: BenchHour[] = [];
    const path = new Map<number, number>();
    let fc = 9;
    path.set(T0, fc);
    for (let t = T0 + HOUR_MS; t <= day(TRIP + 15); t += HOUR_MS) {
        const gen = (t <= day(TRIP) ? LOW : HIGH) / 24;
        fc = fc + gen - K * fc / 24;
        rows.push({ t: t, gen: gen, genFrom: 'log', frac: 1, clear: 0, sun: 0, rain: 0 });
        path.set(t, fc);
    }
    return { rows: rows, fc: t => path.get(t) as number };
}
function intervals(rows: BenchHour[], fc: (t: number) => number, times: number[]): Interval[] {
    const out: Interval[] = [];
    for (let k = 1; k < times.length; k++) {
        let gen = 0;
        for (const r of rows) if (r.t > times[k - 1] && r.t <= times[k]) gen += r.gen;
        out.push({ t1: times[k - 1], f1: fc(times[k - 1]), t2: times[k], f2: fc(times[k]), gen: gen });
    }
    return out;
}

const plainFlat: BenchVariant = { id: 'plain14', version: 1, kind: 'plain', windowDays: 14 };
const plainFc: BenchVariant = { id: 'plain14-fc', version: 1, kind: 'plain', windowDays: 14, steadyFc: true };
const modelFc: BenchVariant = { id: 'm', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', steadyFc: true };

describe('steady burn per ppm of FC', () => {
    const { rows, fc } = pool();
    // tests every 2 days before the trip, then one at its end
    const times: number[] = [];
    for (let d = 0; d <= TRIP; d += 2) times.push(day(d));
    times.push(day(TRIP + 15));
    const ivs = intervals(rows, fc, times);
    const trip = ivs[ivs.length - 1];
    const before = ivs.slice(0, -1);

    it('the per-FC average recovers the pool\'s k from the readings before the trip', () => {
        expect(plainRate(before, day(TRIP), 14, undefined, true)).toBeCloseTo(K, 3);
        // the FC-days of an interval: the mean of its two readings times its days
        expect(fcDays({ t1: day(0), t2: day(2), f1: 8, f2: 10 })).toBeCloseTo(18, 9);
    });

    it('the flat average overshoots the long high-% gap; the per-FC average follows the real FC', () => {
        const actual = trip.gen - (trip.f2 - trip.f1);
        const flatRate = plainRate(before, day(TRIP), 14) as number;
        const fcRate = plainRate(before, day(TRIP), 14, undefined, true) as number;
        const flatMiss = plainLoss(plainFlat, flatRate, rows, trip.t1, trip.f1, trip.t2) - actual;
        const fcMiss = plainLoss(plainFc, fcRate, rows, trip.t1, trip.f1, trip.t2) - actual;
        // the test minus the projection is minus these: the flat one projects several ppm high, as on the Dec trip
        expect(flatMiss).toBeLessThan(-3);
        expect(Math.abs(fcMiss)).toBeLessThan(0.2);
        // the path ends where the loss says
        const end = plainPath(plainFc, fcRate, rows, trip.t1, trip.f1, trip.t2, i => rows[i].dil, () => { });
        expect(end).toBeCloseTo(trip.f1 + trip.gen - (fcMiss + actual), 6);
    });

    it('a model with steadyFc fits b as the burn per ppm of FC and projects the gap', () => {
        const fit = fitVariant(modelFc, ivs, rows, [{ t: T0 - DAY_MS, ppm: 80 }], day(TRIP))!;
        expect(fit.fallback).toBeUndefined();
        expect(fit.b).toBeCloseTo(K, 2);
        const loss = projectLoss(modelFc, fit, rows, [{ t: T0 - DAY_MS, ppm: 80 }], day(TRIP), trip.t1, trip.f1, trip.t2)!;
        expect(Math.abs(loss - (trip.gen - (trip.f2 - trip.f1)))).toBeLessThan(0.3);
        // too few intervals: the fallback is the per-FC 14-day average, and its projection follows FC too
        const few = fitVariant(Object.assign({}, modelFc, { minIntervals: 50 }), ivs, rows, [{ t: T0 - DAY_MS, ppm: 80 }], day(TRIP))!;
        expect(few.fallback).toBe('plain14');
        expect(few.b).toBeCloseTo(K, 3);
        const fl = projectLoss(modelFc, few, rows, [{ t: T0 - DAY_MS, ppm: 80 }], day(TRIP), trip.t1, trip.f1, trip.t2)!;
        expect(Math.abs(fl - (trip.gen - (trip.f2 - trip.f1)))).toBeLessThan(0.2);
    });

    it('replay scores the per-FC plain variant near zero on the trip and the flat one several ppm high', () => {
        const flat = replayVariant(plainFlat, ivs, rows, [], day(TRIP), day(TRIP + 1));
        const per = replayVariant(plainFc, ivs, rows, [], day(TRIP), day(TRIP + 1));
        expect(flat).toHaveLength(1); expect(per).toHaveLength(1);
        expect(flat[0].proj - trip.f2).toBeGreaterThan(3);
        expect(Math.abs(per[0].proj - trip.f2)).toBeLessThan(0.2);
    });

    it('a gap that runs past the rows keeps the last FC for the steady part', () => {
        const rate = 0.05;
        const inside = plainLoss(plainFc, rate, rows, day(TRIP + 14), 15, day(TRIP + 15));
        const past = plainLoss(plainFc, rate, rows, day(TRIP + 14), 15, day(TRIP + 16));
        expect(past - inside).toBeGreaterThan(0.6);
        expect(past - inside).toBeLessThan(0.9);
    });
});

describe('flat variants are unchanged', () => {
    const { rows, fc } = pool();
    const ivs = intervals(rows, fc, [day(0), day(4), day(9), day(15)]);
    it('plainLoss without steadyFc is the rate times the gap (plus the water balance at the start FC)', () => {
        expect(plainLoss(plainFlat, 0.6, rows, day(1), 9, day(4))).toBeCloseTo(1.8, 9);
        const wet = rows.map(r => Object.assign({}, r, { dil: 0.999 }));
        const dil: BenchVariant = Object.assign({}, plainFlat, { dilution: true });
        expect(plainLoss(dil, 0.6, wet, day(1), 9, day(4))).toBeCloseTo(1.8 + 9 * 0.001 * 72, 6);
    });
    it('plainRate without perFc is the consumption per day', () => {
        const c = ivs.reduce((s, iv) => s + iv.gen - (iv.f2 - iv.f1), 0);
        expect(plainRate(ivs, day(15), 30)).toBeCloseTo(c / 15, 9);
    });
});

describe('settings and names', () => {
    it('the defaults carry the four per-FC variants, the last SWG Assist\'s calculation per ppm of FC', () => {
        const ids = DEFAULT_VARIANTS.filter(v => v.steadyFc).map(v => v.id);
        expect(ids).toEqual(['plain14-fc', 'plain14-fc-dil', 'sun-cya-30-fcsteady', 'live-fc']);
        expect(DEFAULT_VARIANTS.find(v => v.id === 'live-fc')!.kind).toBe('copy');
    });
    it('normalizeVariant keeps steadyFc on plain, model and copy variants only', () => {
        expect(normalizeVariant({ id: 'a', kind: 'plain', steadyFc: true })!.steadyFc).toBe(true);
        expect(normalizeVariant({ id: 'b', kind: 'model', steadyFc: true })!.steadyFc).toBe(true);
        expect(normalizeVariant({ id: 'c', kind: 'copy', steadyFc: true })!.steadyFc).toBe(true);
        expect(normalizeVariant({ id: 'e', kind: 'live', steadyFc: true })!.steadyFc).toBeUndefined();
        expect(normalizeVariant({ id: 'd', kind: 'plain', steadyFc: 'yes' })!.steadyFc).toBeUndefined();
    });
    it('names say per-FC', () => {
        expect(shortNameOf(plainFc)).toBe('per-FC avg 14d');
        expect(shortNameOf(plainFlat)).toBe('flat avg 14d');
        expect(shortNameOf(modelFc)).toBe('sun x FC/CYA +b x FC 30d');
        expect(shortNameOf({ id: 'live-fc', version: 1, kind: 'copy', steadyFc: true }, 14)).toBe('day-weighted per-FC avg 14d');
        expect(shortNameOf({ id: 'live', version: 2, kind: 'copy' }, 14)).toBe('day-weighted avg 14d');
        expect(changeText('steadyFc', false, true)).toBe('a steady burn per ppm of FC instead of a flat one');
    });
});

// Model a per ppm of FC (live-fc): SWG Assist's rule (livePath) with its burn average divided by the mean FC of its window (windowFc).
describe('SWG Assist\'s calculation per ppm of FC', () => {
    // sunrise 06:00, sunset 18:00 (local minutes); the day equivalents weight day and night hours as SWG Assist does
    const dm = new DayModel(360, 1080, 360);
    const allDay = () => dm;
    const still = (n: number): BenchHour[] => Array.from({ length: n }, (_, i) => ({ t: T0 + (i + 1) * HOUR_MS, gen: 0, genFrom: 'log', frac: 1, clear: 0, sun: 0, rain: 0 }));
    const none = () => {};

    it('windowFc is the mean FC over the same window as plainRate', () => {
        const ivs: Interval[] = [{ t1: day(0), f1: 8, t2: day(2), f2: 10, gen: 0 }, { t1: day(2), f1: 10, t2: day(4), f2: 12, gen: 0 }];
        expect(windowFc(ivs, day(4), 14)).toBeCloseTo((18 + 22) / 4, 9);
        // only the intervals known by asOf
        expect(windowFc(ivs, day(3), 14)).toBeCloseTo(9, 9);
        expect(windowFc([], day(4), 14)).toBeUndefined();
    });
    it('at the reference FC an hour burns the flat average; at twice the reference, twice that', () => {
        const rows = still(1);
        const flat = livePath(rows, allDay, 2.4, 1, [], T0, 10, T0 + HOUR_MS, undefined, 0, none);
        const atRef = livePath(rows, allDay, 2.4, 1, [], T0, 10, T0 + HOUR_MS, undefined, 0, none, 10);
        const twice = livePath(rows, allDay, 2.4, 1, [], T0, 10, T0 + HOUR_MS, undefined, 0, none, 5);
        expect(10 - flat).toBeCloseTo(2.4 * dm.dayEq(T0, T0 + HOUR_MS), 9);
        expect(atRef).toBeCloseTo(flat, 9);
        expect(10 - twice).toBeCloseTo(2 * (10 - flat), 9);
    });
    it('over days the per-FC burn falls with FC, so it ends above the flat line and never below 0', () => {
        const rows = still(10 * 24);
        const flat = livePath(rows, allDay, 0.8, 1, [], T0, 10, T0 + 10 * DAY_MS, undefined, 0, none);
        const perFc = livePath(rows, allDay, 0.8, 1, [], T0, 10, T0 + 10 * DAY_MS, undefined, 0, none, 10);
        const eq = dm.dayEq(T0, T0 + 10 * DAY_MS);
        expect(flat).toBeCloseTo(10 - 0.8 * eq, 6);
        // burn 0.08 per ppm a day equivalent: close to 10 x exp(-0.08 x eq), hour by hour
        expect(perFc).toBeGreaterThan(flat);
        expect(perFc).toBeCloseTo(10 * Math.exp(-0.08 * eq), 1);
    });
    it('without fcRef (or with 0) livePath is unchanged', () => {
        const rows = still(48);
        const a = livePath(rows, allDay, 1, 0.7, [], T0, 8, T0 + 2 * DAY_MS, undefined, 0, none);
        expect(a).toBeCloseTo(8 - 0.7 * dm.dayEq(T0, T0 + 2 * DAY_MS), 9);
        expect(livePath(rows, allDay, 1, 0.7, [], T0, 8, T0 + 2 * DAY_MS, undefined, 0, none, 0)).toBeCloseTo(a, 12);
    });
});
