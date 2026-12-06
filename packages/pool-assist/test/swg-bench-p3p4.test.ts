// P3 and P4 of the plugin design: the hourly sun kept and worked out in slices (the same values as before), the job queue (nothing skipped, the
// same kind joined), and the model parameters' apparent volume from salt and stabilizer additions.
import { describe, expect, it } from 'vitest';
import { DEFAULT_GEOMETRY, DAY_MS, HOUR_MS, BenchHour, buildHourlyInputs, clearSkyRadiation, poolSunFraction, sunOfHour, warmSun } from '../src/AutoSwgBenchModel';
import { apparentVolumeFromSalt, apparentVolumeFromStabilizer, MG_PER_LB_PER_L_PER_GAL, modelParameters, saltOffsets } from '../src/AutoSwgBenchParams';
import { autoSwgBench } from '../src/AutoSwgBench';
import { testHost } from './helpers/setup';

const LAT = 28.5, LON = -81.4;
const T0 = Date.UTC(2026, 5, 21, 12);

describe('the hourly sun, kept', () => {
    it('gives the same values as working them out', () => {
        for (const t of [T0, T0 + 3 * HOUR_MS, T0 + 7 * HOUR_MS]) {
            let frac = 0, clear = 0;
            for (let k = 0; k < 6; k++) { const x = t - HOUR_MS + (5 + 10 * k) * 60000; frac += poolSunFraction(x, LAT, LON, DEFAULT_GEOMETRY).total; clear += clearSkyRadiation(x, LAT, LON); }
            const v = sunOfHour(t, LAT, LON, DEFAULT_GEOMETRY);
            expect(v.frac).toBe(frac / 6);
            expect(v.clear).toBe(clear / 6);
        }
    });
    it('rows built after warmSun are the same as rows built cold, and warmSun gives the loop back', async () => {
        const src: any = { lat: LAT, lon: LON, gallons: 12000, cellLbsPerDay: 1.47, outputHours: [], swgEntries: [], chlorine: [], weather: [], waterTemp: [], pump: [], salt: [] };
        const from = T0 - 20 * DAY_MS, to = T0;
        const cold = buildHourlyInputs(src, from, to, Object.assign({}, DEFAULT_GEOMETRY, { nearestIn: DEFAULT_GEOMETRY.nearestIn + 1 }));
        let yields = 0;
        await warmSun(from, to, LAT, LON, DEFAULT_GEOMETRY, async () => { yields++; }, 0);
        expect(yields).toBeGreaterThan(10);
        const warm = buildHourlyInputs(src, from, to, DEFAULT_GEOMETRY);
        const again = buildHourlyInputs(src, from, to, DEFAULT_GEOMETRY);
        expect(warm.map(r => [r.frac, r.clear])).toEqual(again.map(r => [r.frac, r.clear]));
        expect(cold.length).toBe(warm.length);
    });
});

describe('the job queue', () => {
    it('runs every job asked for, joins the same kind waiting, and is empty after', async () => {
        testHost();
        const a = autoSwgBench.onReadings(Date.now()), b = autoSwgBench.onReadings(Date.now()), c = autoSwgBench.onCheck(Date.now());
        await Promise.all([a, b, c]);
        const st = autoSwgBench.runStatus();
        expect(st.queue).toEqual({ running: undefined, waiting: [] });
        expect(st.busy).toBe(false);
        expect(typeof st.lastCheck).toBe('string');
        expect(typeof st.lastScored).toBe('string');
    });
    it('the scoreboard is worked out by the queue and served with what is running now', async () => {
        testHost();
        const b = await autoSwgBench.scoreboardCached(true);
        expect(Array.isArray(b.variants)).toBe(true);
        expect(b.queue).toEqual({ running: undefined, waiting: [] });
        expect(typeof b.boardAt).toBe('string');
    });
    // 2026-12-06: worked out on the request, the water report held njsPC 1.3 to 1.5 s on the Pi
    it('the water report is worked out by the queue and kept for the hour; a new hour answers with the last one while the queue works', async () => {
        testHost();
        const a = await autoSwgBench.waterReportCached(14);
        const b = await autoSwgBench.waterReportCached(14);
        expect(b).toBe(a);
        expect(autoSwgBench.runStatus().queue).toEqual({ running: undefined, waiting: [] });
        const real = Date.now;
        const later = real() + 2 * HOUR_MS;
        Date.now = () => later;
        try {
            const c = await autoSwgBench.waterReportCached(14);
            expect(c.stale).toBe(true);
            expect(typeof c.reportAt).toBe('string');
            await new Promise(r => setTimeout(r, 50));
            const d = await autoSwgBench.waterReportCached(14);
            expect(d.stale).toBeUndefined();
            expect(d).not.toBe(a);
        }
        finally { Date.now = real; }
    });
    it('after a change to the water log the request waits for the new report', async () => {
        testHost();
        const a = await autoSwgBench.waterReportCached(14);
        const e = autoSwgBench.addWater({ t: Date.now() - HOUR_MS, kind: 'level', level: 0.5 });
        try {
            const b = await autoSwgBench.waterReportCached(14);
            expect(b).not.toBe(a);
            expect(b.stale).toBeUndefined();
            expect(b.log.some((x: any) => x.kind === 'level' && x.level === 0.5)).toBe(true);
        }
        finally { autoSwgBench.removeWater(e.id); }
    });
    // 2026-12-06: the top of the skimmer opening is at +2.75 in against the mark; above it the skimmer stops skimming
    it('the water report warns when the level is above the top of the skimmer', () => {
        const h = testHost();
        h.config.autoSwg = () => ({ gallons: 12000, swgLbsPerDay: 0, shareCode: false });
        autoSwgBench.putSettings({ water: { skimmerTopIn: 2.75, evapScale: 0 } });
        expect(autoSwgBench.getSettings().water.skimmerTopIn).toBe(2.75);
        const hi = autoSwgBench.addWater({ t: Date.now() - 3 * HOUR_MS, kind: 'level', level: 3 });
        const a = autoSwgBench.waterReport(14);
        expect(a.levelFrom).toBe('mark');
        expect(a.skimmerTopIn).toBe(2.75);
        expect(a.overSkimmer).toBe(true);
        autoSwgBench.removeWater(hi.id);
        const lo = autoSwgBench.addWater({ t: Date.now() - 3 * HOUR_MS, kind: 'level', level: 2 });
        const b = autoSwgBench.waterReport(14);
        expect(b.overSkimmer).toBe(false);
        autoSwgBench.removeWater(lo.id);
        // before any level reading the level is not against the mark: no skimmer warning either way
        expect(autoSwgBench.waterReport(14).overSkimmer).toBeUndefined();
        autoSwgBench.putSettings({ water: { skimmerTopIn: null, evapScale: 1 } });
    });
    // 2026-12-06: a level reading went in for 10 PM at 10:45 AM, and the bench ignored it until then
    it('the water log refuses an entry ahead of now, beyond a few minutes of clock difference', () => {
        testHost();
        expect(autoSwgBench.addWater({ t: Date.now() + 11 * HOUR_MS, kind: 'level', level: 2 })).toBeUndefined();
        expect(autoSwgBench.addWater({ t: Date.now() + HOUR_MS, kind: 'add', inches: 1 })).toBeUndefined();
        const ok = autoSwgBench.addWater({ t: Date.now() + 2 * 60000, kind: 'level', level: 2 });
        expect(ok && ok.level).toBe(2);
        autoSwgBench.removeWater(ok.id);
    });
});

// Rows with a salt reading every hour: `level(t)`.
function saltRows(from: number, to: number, level: (t: number) => number): BenchHour[] {
    const rows: BenchHour[] = [];
    for (let t = from; t <= to; t += HOUR_MS) rows.push({ t: t, gen: 0, genFrom: 'none', frac: 0, clear: 0, salt: level(t) } as any);
    return rows;
}

describe('the apparent volume', () => {
    const tA = T0 + 10 * DAY_MS;
    it('from a salt addition: pounds x 119826 / the rise', () => {
        const rows = saltRows(T0, T0 + 30 * DAY_MS, t => t < tA + DAY_MS ? 3000 : 3400);
        const r = apparentVolumeFromSalt(rows, [{ t: tA, pounds: 40 }], undefined, T0 + 30 * DAY_MS);
        expect(r[0]).toMatchObject({ before: 3000, after: 3400, rise: 400, gallons: Math.round(40 * MG_PER_LB_PER_L_PER_GAL / 400) });
    });
    it('leaves out an addition too recent, too small or with another one in its window', () => {
        const rows = saltRows(T0, T0 + 30 * DAY_MS, t => t < tA + DAY_MS ? 3000 : 3050);
        const r = apparentVolumeFromSalt(rows, [{ t: tA, pounds: 40 }, { t: tA + 20 * DAY_MS, pounds: 40 }], undefined, tA + 22 * DAY_MS);
        expect(r[0].skipped).toMatch(/under 150/);
        expect(r[1].skipped).toMatch(/too recent/);
        const r2 = apparentVolumeFromSalt(rows, [{ t: tA, pounds: 40 }, { t: tA + 2 * DAY_MS, pounds: 40 }], undefined, T0 + 30 * DAY_MS);
        expect(r2[0].skipped).toMatch(/another addition/);
    });
    it('from a stabilizer addition: grams x 1000 / (L per gal x the rise)', () => {
        const r = apparentVolumeFromStabilizer([{ t: tA, ppm: 20, grams: 907 }], [{ t: tA - DAY_MS, ppm: 50 }, { t: tA + 5 * DAY_MS, ppm: 70 }], undefined);
        expect(r[0]).toMatchObject({ before: 50, after: 70, rise: 20, gallons: Math.round(907000 / (3.785411784 * 20)) });
    });
    it('the salt sensor offset is the test minus the cell the same day', () => {
        const rows = saltRows(T0, T0 + 5 * DAY_MS, () => 3100);
        expect(saltOffsets([{ t: T0 + 2 * DAY_MS, v: 3200 }], rows)).toEqual([100]);
    });
    it('the parameters report the apparent volume against the entered gallons', () => {
        const rows = saltRows(T0, T0 + 30 * DAY_MS, t => t < tA + DAY_MS ? 3000 : 3400);
        const p = modelParameters({
            now: T0 + 30 * DAY_MS, gallonsEntered: 12000, poolMathGallons: 12000, outline: DEFAULT_GEOMETRY.outline, deckToWaterIn: 5, rows: rows,
            saltAdds: [{ t: tA, pounds: 40 }], stabAdds: [], cyaTests: [], saltTests: [], water: undefined, rainK: 0.0196, evapScale: 1,
            cellLbsPerDay: 1.47, phFits: [], acidStrengths: []
        });
        expect(p.params.apparentVolumeSalt.value).toBe(11983);
        expect(p.params.apparentVolumeSalt.note).toMatch(/1 x the entered gallons/);
        expect(p.params.meanDepth.value).toBeGreaterThan(40);
    });
});
