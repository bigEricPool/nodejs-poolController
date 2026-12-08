// Model a, the bench's copy of SWG Assist's calculation, uses every setting and input SWG Assist does: it runs SWG Assist's own calculation through
// the host (shared.swgAssistProjector, which njsPC builds from the same settings snapshot as the live check, autoSwgProjectionParams in State.ts).
// On a simulated pool, for the settings as they are and for each setting changed on its own, the copy's fit at a check (its burn and FC now) and its
// score of each test (what it expected a minute before the test, knowing the tests up to the start) must be SWG Assist's own numbers. Each setting
// must also change those numbers at some check, so this history can show a setting that is not passed through.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AutoSwgParams, ArchivedHistory, chlorineAdditionPpm, computeRecommendation } from '../../../controller/AutoSwgService';
import { autoSwgBench } from '../src/AutoSwgBench';
import { makeTestHost, testHost } from './helpers/setup';

const DAY = 86400000, H = 3600000;
const HTML = '<html><body></body></html>';
const SR = 6 * 60 + 45, SS = 17 * 60 + 10;
const GALLONS = 15000, FULL_PPM_DAY = 4.9;

// A simulated pool: the burn follows the water temperature, the SWG % is set every few days to steer FC to 8, liquid chlorine is added (and logged)
// when FC runs low, and now and then FC rises more than everything made explains.
function simulate(): ArchivedHistory {
    let seed = 5;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    const start = day0.getTime() - 120 * DAY, end = day0.getTime() - 4 * DAY;
    const tempAt = (t: number) => 74 + 9 * Math.sin((t - start) / (5 * DAY));
    const burnAt = (t: number) => 2 + 0.12 * (tempAt(t) - 74);
    const fc: ArchivedHistory['fc'] = [], swg: ArchivedHistory['swg'] = [], chlorine: ArchivedHistory['chlorine'] = [], temp: { ts: Date; value: number }[] = [];
    let v = 8, pct = 40, nextSwg = start - 3 * DAY, nextTest = start + 9 * H, k = 0;
    const dayH = (SS - SR) / 60, share = dayH / (dayH + 0.5 * (24 - dayH));
    for (let t = start - 3 * DAY; t < end; t += H) {
        if (t >= nextSwg) {
            pct = Math.max(0, Math.min(100, Math.round(((burnAt(t) + (8 - v) / 3) / FULL_PPM_DAY) * 100)));
            swg.push({ ts: new Date(t), pct: pct, hrs: 10, ppmPerDay: Math.round(pct / 100 * FULL_PPM_DAY * 100) / 100 });
            nextSwg = t + Math.round(2 + rnd() * 3) * DAY + 3 * H;
        }
        const m = new Date(t); const min = m.getHours() * 60 + m.getMinutes();
        if (min >= SR && min < SR + 600) v += (pct / 100 * FULL_PPM_DAY) / 10;
        v -= burnAt(t) * (min >= SR && min < SS ? share / dayH : (1 - share) / (24 - dayH));
        if (t >= nextTest) {
            if (k % 9 === 4) v += 2.2;
            fc.push({ ts: new Date(t), value: Math.round(Math.max(0, v + (rnd() - 0.5) * 0.3) * 2) / 2 });
            temp.push({ ts: new Date(t), value: Math.round(tempAt(t)) });
            if (v < 6.5) { const c = { ts: new Date(t + 2 * H), percent: 10, ml: 1500 } as any; chlorine.push(c); v += chlorineAdditionPpm(c, GALLONS); }
            nextTest = t + Math.round(20 + rnd() * 30) * H;
            k++;
        }
    }
    return { fc, swg, cya: [{ ts: new Date(start), value: 70 }], chlorine, temp };
}
const archive = simulate();
const readings = archive.fc.map(e => ({ t: e.ts.getTime(), fc: e.value }));
// the checks: 6 and 30 hours after each test of the last 45 days
const checks: number[] = [];
for (const r of readings) if (r.t > Date.now() - 45 * DAY) for (const h of [6, 30]) checks.push(r.t + h * H);

const base: AutoSwgParams = {
    shareCode: 'test', gallons: GALLONS, swgLbsPerDay: 1.47, swgStartTime: '06:45', swgStopTime: '16:45', timezone: 'America/New_York',
    windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, sunriseTime: '06:45', sunsetTime: '17:10',
    projectionWeight: 0.65, projectionTaperStartDays: 3, projectionTaperEndDays: 0, overshootPpmPerDay: 0.1, troughFloor: true, nightBurnRatio: 0.5,
    creditChlorineAdditions: true, fcAnomalyTolerancePpm: 2, burnTempAdjust: false,
};
const calc = async (p: AutoSwgParams, asOf: number, dataAsOf?: number) => {
    const r = await computeRecommendation(Object.assign({}, p, { asOf: new Date(asOf), dataAsOf: typeof dataAsOf === 'number' ? new Date(dataAsOf) : undefined }), HTML, [], undefined, archive);
    return { fc: r.projectedCurrentFc, burn: r.avgConsumptionPpmPerDay, weight: r.projectionWeight, reading: { t: new Date(r.mostRecentFc.ts).getTime(), fc: r.mostRecentFc.value } };
};
// the host as njsPC sets it up: the projector runs SWG Assist's calculation with these settings
const useSettings = (p: AutoSwgParams) => {
    const h = makeTestHost();
    testHost({ shared: Object.assign({}, h.shared, { swgAssistProjector: () => (asOf: number, dataAsOf?: number) => calc(p, asOf, dataAsOf).catch(() => undefined) }) });
};
const copyVariant = () => autoSwgBench.getSettings().variants.find(v => v.id === 'live')!;
// the bench's inputs, as far as the copy reads them (the tests; no hourly rows: what the cell made is SWG Assist's to count)
const inputs = (): any => ({ readings: readings, rows: [], intervals: [], starts: { chlor: Infinity, weather: Infinity, temp: Infinity, pump: Infinity }, skipFit: () => false, skipFitTrips: () => false, cyaSrc: [], gallons: GALLONS, sources: { chlorine: [], swgEntries: [] } });

const changes: [string, Partial<AutoSwgParams>][] = [
    ['the settings as they are', {}],
    ['windowDays', { windowDays: 7 }],
    ['projectionWeight', { projectionWeight: 0.9 }],
    ['projectionTaperStartDays and projectionTaperEndDays', { projectionTaperStartDays: 1, projectionTaperEndDays: 4 }],
    ['nightBurnRatio', { nightBurnRatio: 0.8 }],
    ['daytimeLossSharePct', { daytimeSharePct: 80 }],
    ['creditChlorineAdditions', { creditChlorineAdditions: false }],
    ['fcAnomalyTolerancePpm', { fcAnomalyTolerancePpm: 0.5 }],
    ['burnTempAdjust', { burnTempAdjust: true }],
    ['swgStartTime and swgStopTime (the run window)', { swgStartTime: '09:00', swgStopTime: '19:00' }],
];

describe("model a (the bench's copy) is SWG Assist's own calculation, with every setting", () => {
    for (const [name, change] of changes) {
        it(`${name}: the copy's fit and scores are SWG Assist's numbers`, async () => {
            const p = Object.assign({}, base, change);
            useSettings(p);
            (autoSwgBench as any).settings = undefined;
            const bench: any = autoSwgBench, v = copyVariant(), inp = inputs();
            let compared = 0, scored = 0, mattered = 0;
            for (const t of checks) {
                const fit = await bench.fitAt(v, inp, t, false);
                const own = await calc(p, t), before = await calc(base, t);
                expect([fit.fit.b, fit.fit.fcNow, fit.fit.w, fit.fit.from], new Date(t).toISOString()).toEqual([own.burn, own.fc, own.weight, own.reading.t]);
                compared++;
                if (Math.abs(own.burn - before.burn) >= 0.05 || Math.abs(own.fc - before.fc) >= 0.05) mattered++;
                // the next test after the check, scored from the test before it
                const k = readings.findIndex(r => r.t > t);
                if (k < 1) continue;
                const rows: any[] = await bench.scoreTest(v, inp, k, fit, false);
                const next = rows.find(r => r.horizon === 'next');
                const want = await calc(p, readings[k].t - 60000, readings[k - 1].t + 1000);
                expect(next && next.proj, `the score of ${new Date(readings[k].t).toISOString()}`).toBe(want.fc);
                scored++;
            }
            expect(compared).toBeGreaterThan(40);
            expect(scored).toBeGreaterThan(20);
            if (name !== 'the settings as they are') expect(mattered, `${name} changed SWG Assist's burn or FC at no check, so this history cannot show it`).toBeGreaterThan(0);
            (autoSwgBench as any).settings = undefined;
        }, 120000);
    }
    it('without the projector (njsPC has not set it up) the copy has no fit', async () => {
        testHost();
        (autoSwgBench as any).settings = undefined;
        expect(await (autoSwgBench as any).fitAt(copyVariant(), inputs(), checks[0], false)).toBeUndefined();
    });
});
