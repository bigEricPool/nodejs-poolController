// SWG Assist Model Bench, 2026-12-06: the hours a projection runs ahead make what the SWG % in force makes. Before, each hour ahead repeated the
// chlorine of the same hour a day earlier, so after the 2026-11-20 to 12-05 trip (18% Away) every bench line rose for days while SWG Assist had
// set 0% and FC was falling. Synthetic rows only.
import { describe, expect, it } from 'vitest';
import { BenchHour, DAY_MS, extendRows, HOUR_MS, swgPlanAt } from '../src/AutoSwgBenchModel';

const T0 = Date.UTC(2026, 10, 1);
// A week of rows: the cell makes `ppmPerHour` in the hours 12:00 to 23:59 UTC (slots 12-23), nothing else.
function week(ppmPerHour: number, days = 7): BenchHour[] {
    const out: BenchHour[] = [];
    for (let t = T0 + HOUR_MS; t <= T0 + days * DAY_MS; t += HOUR_MS) {
        const h = Math.floor(((t - HOUR_MS) % DAY_MS) / HOUR_MS);
        out.push({ t: t, gen: h >= 12 ? ppmPerHour : 0, genFrom: 'log', frac: 0, clear: 0 });
    }
    return out;
}
const ahead = (rows: BenchHour[], ext: BenchHour[]) => ext.slice(rows.length);
const sum = (r: BenchHour[]) => r.reduce((a, x) => a + x.gen, 0);

describe('the hours ahead of a projection', () => {
    it('make nothing at 0%, whatever the cell made the day before', () => {
        const rows = week(0.1);
        const ext = extendRows(rows, rows[rows.length - 1].t + 3 * DAY_MS, { ppmPerDay: 0, hrs: 12 });
        expect(ahead(rows, ext).length).toBe(72);
        expect(sum(ahead(rows, ext))).toBe(0);
    });
    it('make the plan\'s ppm a day, in the hours the cell ran in the last week', () => {
        const rows = week(0.1);
        const ext = ahead(rows, extendRows(rows, rows[rows.length - 1].t + 2 * DAY_MS, { ppmPerDay: 3, hrs: 12 }));
        expect(sum(ext.slice(0, 24))).toBeCloseTo(3, 9);
        expect(sum(ext.slice(24, 48))).toBeCloseTo(3, 9);
        // only in the slots the cell ran (12-23 UTC), evenly as it ran evenly
        for (const r of ext) {
            const h = Math.floor(((r.t - HOUR_MS) % DAY_MS) / HOUR_MS);
            expect(r.gen).toBeCloseTo(h >= 12 ? 0.25 : 0, 9);
        }
    });
    it('after a week off, spread the plan over its run hours centred on 12:10 local time', () => {
        const rows = week(0);
        const ext = ahead(rows, extendRows(rows, rows[rows.length - 1].t + DAY_MS, { ppmPerDay: 2.4, hrs: 8 }));
        expect(sum(ext)).toBeCloseTo(2.4, 6);
        expect(ext.filter(r => r.gen > 0).length).toBeGreaterThanOrEqual(8);
        expect(ext.filter(r => r.gen > 0).length).toBeLessThanOrEqual(9);
    });
    it('without a plan, repeat the day before as before', () => {
        const rows = week(0.1);
        const ext = ahead(rows, extendRows(rows, rows[rows.length - 1].t + DAY_MS));
        expect(sum(ext)).toBeCloseTo(1.2, 9);
    });
    it('leave the rows that happened alone', () => {
        const rows = week(0.1);
        const ext = extendRows(rows, rows[rows.length - 1].t + DAY_MS, { ppmPerDay: 0, hrs: 12 });
        expect(ext.slice(0, rows.length).map(r => r.gen)).toEqual(rows.map(r => r.gen));
    });
    it('take the SWG entry in force at the check', () => {
        const entries = [{ ts: 100, ppmPerDay: 1.3, hrs: 12 }, { ts: 300, ppmPerDay: 0, hrs: 12 }, { ts: 500, ppmPerDay: 2, hrs: 12 }];
        expect(swgPlanAt(entries, 400)).toEqual({ ppmPerDay: 0, hrs: 12 });
        expect(swgPlanAt(entries, 250)).toEqual({ ppmPerDay: 1.3, hrs: 12 });
        expect(swgPlanAt(entries, 50)).toBeUndefined();
    });
});
