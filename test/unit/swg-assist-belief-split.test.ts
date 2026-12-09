// Parity for the split of computeRecommendation into cleanTests -> belief -> decision (controller/AutoSwgService.ts, controller/SwgAssistTests.ts;
// restructure plan stage 1). The split must not change a single result field: over about 200 check times in range control and about 200 in the point
// target mode, on a simulated pool, every field of the result (rationale included) must hash to what the calculation gave before the split
// (test/unit/fixtures/swg-belief-split-golden.json, written from the code before the split with PARITY_WRITE=1). Only the records the split adds,
// `belief` and `generation`, are left out of the comparison; they are checked on their own below.
// The checks cover past calculations (asOf, as the reports run them) and live checks (no asOf; the clock is set to the check time), with an active
// model and a shadow model on some, the storm and outage response, Away with the multiplier, an in-flight target, liquid chlorine, super chlorinate
// runs and the cycle count from a power log.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AutoSwgParams, AutoSwgResult, ArchivedHistory, chlorineAdditionPpm, computeRecommendation } from '../../controller/AutoSwgService';

const DAY = 86400000, H = 3600000;
const HTML = '<html><body></body></html>';
const SR = 6 * 60 + 45, SS = 17 * 60 + 10;
const GALLONS = 15000, FULL_PPM_DAY = 4.9;
const DAY0 = Date.UTC(2026, 9, 1, 4);   // a fixed start, so the golden file does not depend on the day the test runs
const GOLDEN = path.join(__dirname, 'fixtures', 'swg-belief-split-golden.json');

// A simulated pool (as in the bench copy parity test, with a fixed start): the burn follows the water temperature, the SWG % is set every few days to
// steer FC to 8, liquid chlorine is added (and logged) when FC runs low, and now and then FC rises more than everything made explains.
function simulate() {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const start = DAY0, end = DAY0 + 110 * DAY;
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
            // a long gap now and then, so some checks run on a stale reading
            nextTest = t + (k % 5 === 2 ? 4.5 * DAY : Math.round(20 + rnd() * 30) * H);
            k++;
        }
    }
    // the chlorinator's power log for the last 40 days: on at the window start, off at its end, with a blip now and then
    const powerEvents: { t: number; on: boolean }[] = [];
    for (let d = 70; d < 110; d++) {
        const on = DAY0 + d * DAY + 7 * H, off = on + 10 * H;
        powerEvents.push({ t: on, on: true });
        if (d % 6 === 0) { powerEvents.push({ t: on + 3 * H, on: false }); powerEvents.push({ t: on + 3.5 * H, on: true }); }
        powerEvents.push({ t: off, on: false });
    }
    const superChlorRuns = [{ startMs: DAY0 + 80 * DAY + 8 * H, endMs: DAY0 + 81 * DAY + 2 * H, poweredHours: 9 }];
    return { archive: { fc, swg, cya: [{ ts: new Date(start), value: 70 }], chlorine, temp } as ArchivedHistory, powerEvents, superChlorRuns };
}
const sim = simulate();
const readings = sim.archive.fc.map(e => e.ts.getTime());

const base: AutoSwgParams = {
    shareCode: 'test', gallons: GALLONS, swgLbsPerDay: 1.47, swgStartTime: '06:45', swgStopTime: '16:45', timezone: 'America/New_York',
    windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, sunriseTime: '06:45', sunsetTime: '17:10',
    projectionWeight: 0.65, projectionTaperStartDays: 3, projectionTaperEndDays: 0, overshootPpmPerDay: 0.1, troughFloor: true, nightBurnRatio: 0.5,
    creditChlorineAdditions: true, fcAnomalyTolerancePpm: 2, burnTempAdjust: false, superChlorRuns: sim.superChlorRuns, powerEvents: sim.powerEvents, faultHours: [],
    chlorCycle: { cycleHours: 3, restartsOnPower: true, burstFirst: true },
};
const BAND = { low: 7, high: 10, trim: 0.2, biasPerDay: 0.05, guardPerDay: 0.3, guardCap: 2, boostPeriods: 1, peakCap: true, integral: 0.3, scaledBias: true, highHoldDays: 2 };

// a model's numbers for the active and shadow model: starts from the last reading, a little off the built-in ones
const modelInput = (b: { lastFcMs: number; fcNow: number; burnPerDay: number }, k: number) => ({
    run: b.lastFcMs + H, fromReading: { t: b.lastFcMs, fc: 8 }, fcNow: b.fcNow + 0.3 * k, burnPerDay: b.burnPerDay * (1 + 0.05 * k), horizonHours: 72, basis: `m${k}@1`
});

interface Check { key: string; now: number; live: boolean; p: AutoSwgParams; }
function checks(): Check[] {
    const out: Check[] = [];
    const recent = readings.filter(t => t > DAY0 + 50 * DAY && t < DAY0 + 108 * DAY);
    recent.forEach((r, i) => {
        for (const mode of ['band', 'target'] as const) {
            const p0: AutoSwgParams = Object.assign({}, base, mode === 'band' ? { band: Object.assign({}, BAND, { coasting: i % 2 === 0 }) } : {});
            // past calculations: 6 and 30 hours after the test, and a stale one 4 days on
            for (const h of [6, 30, 60, 96]) out.push({ key: `${mode}/asOf/${i}/${h}`, now: r + h * H, live: false, p: p0 });
            // live checks with the extras a live check can have, one combination per reading
            const v = i % 6;
            const p: AutoSwgParams = Object.assign({}, p0);
            if (v === 1 || v === 4) p.estimator = async b => ({ model: 'model.fc.test:a', basis: 'a@1', version: 1, input: modelInput(b, 1), points: [{ t: b.lastFcMs, fc: 8 }, { t: b.lastFcMs + 3 * DAY, fc: 6.5 }], skipped: [] });
            if (v === 2) p.estimator = async () => ({ skipped: [{ model: 'model.fc.test:a', reason: 'it timed out' }] });
            if (v === 3 || v === 4) p.shadowEstimator = async b => ({ model: 'model.fc.test:s', input: modelInput(b, -1) });
            if (v === 5) p.shadow = { model: 'model.fc.test:s', fallback: 'the bench is not loaded' };
            if (mode === 'target' && v === 2) p.inFlight = { targetFc: 8.5, targetDate: new Date(r + 40 * H), strayPpm: 1.5 };
            if (mode === 'target' && v === 5) p.away = { active: true, normalTargetFc: 8.5, maintMultiplier: 2 };
            if (mode === 'band' && v === 5) p.away = { active: true, normalTargetFc: 8.5 };
            for (const h of [10, 50, 80, 110]) {
                const now = r + h * H;
                const ph: AutoSwgParams = Object.assign({}, p);
                // a salt fall over the day before the check (so after the last reading when that is old), and an outage before that
                if (v === 0 || v === 3 || v === 4 || v === 5) {
                    ph.storm = { apply: v !== 3, maxExtraPct: 20 };
                    ph.saltDrop = { fromPpm: 3400, toPpm: 3000, pct: 0.12, fromAt: new Date(now - 20 * H).toISOString(), toAt: new Date(now - H).toISOString() };
                    ph.stormSaltDrop = ph.saltDrop;
                    ph.outages = [{ from: new Date(now - 30 * H).toISOString(), to: new Date(now - 24 * H).toISOString() }];
                }
                out.push({ key: `${mode}/live/${i}/${h}`, now, live: true, p: ph });
            }
        }
    });
    return out;
}

async function run(c: Check): Promise<AutoSwgResult> {
    if (!c.live) return computeRecommendation(Object.assign({}, c.p, { asOf: new Date(c.now) }), HTML, [], undefined, sim.archive);
    vi.setSystemTime(c.now);
    try {
        const lastBefore = readings.filter(t => t <= c.now);
        // a live check sees only what had been logged by then: the archive cut at the check (the page holds what was logged)
        const cut: ArchivedHistory = {
            fc: sim.archive.fc.filter(e => e.ts.getTime() <= c.now), swg: sim.archive.swg.filter(e => e.ts.getTime() <= c.now),
            cya: sim.archive.cya, chlorine: sim.archive.chlorine.filter(e => e.ts.getTime() <= c.now), temp: (sim.archive as any).temp.filter((e: any) => e.ts.getTime() <= c.now)
        } as ArchivedHistory;
        if (!lastBefore.length) throw new Error('no reading');
        return await computeRecommendation(Object.assign({}, c.p), HTML, [], undefined, cut);
    }
    finally { vi.useRealTimers(); vi.useFakeTimers({ toFake: ['Date'] }); }
}

// the result without the records the split adds, as JSON with the keys in a fixed order
const NEW_RECORDS = ['belief', 'generation'];
function canonical(r: any): string {
    const strip = (x: any): any => {
        if (Array.isArray(x)) return x.map(strip);
        if (x && typeof x === 'object' && !(x instanceof Date)) {
            const o: any = {};
            for (const k of Object.keys(x).sort()) { if (typeof x[k] === 'function') continue; o[k] = strip(x[k]); }
            return o;
        }
        return x;
    };
    const copy = Object.assign({}, r);
    for (const k of NEW_RECORDS) delete copy[k];
    return JSON.stringify(strip(copy));
}
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);

describe('computeRecommendation split into cleanTests, belief and decision', () => {
    const list = checks();
    const got: { [key: string]: string } = {};
    const full: { [key: string]: any } = {};
    const results: { [key: string]: AutoSwgResult } = {};
    vi.useFakeTimers({ toFake: ['Date'] });
    afterAll(() => {
        vi.useRealTimers();
        if (process.env.PARITY_WRITE === '1') fs.writeFileSync(GOLDEN, JSON.stringify(got, null, 1) + '\n');
        if (process.env.PARITY_DUMP) fs.writeFileSync(process.env.PARITY_DUMP, JSON.stringify(full));
    });

    it('covers about 200 checks in each mode, live and past', () => {
        expect(list.filter(c => c.key.startsWith('band/')).length).toBeGreaterThanOrEqual(180);
        expect(list.filter(c => c.key.startsWith('target/')).length).toBeGreaterThanOrEqual(180);
    });

    it('gives every result field exactly as before the split', async () => {
        for (const c of list) {
            let s: string;
            try { const r = await run(c); results[c.key] = r; s = canonical(r); full[c.key] = JSON.parse(s); }
            catch (err) { s = `error: ${err && err.message}`; full[c.key] = s; }
            got[c.key] = hash(s);
        }
        // the checks must exercise what they are meant to: range control and the target, an active model, the storm, Away, the stale floor
        const all = Object.values(results);
        expect(all.filter(r => r.bandMode).length).toBeGreaterThan(100);
        expect(all.filter(r => r.control && r.control.model).length).toBeGreaterThan(20);
        expect(all.filter(r => r.stormApplied).length).toBeGreaterThan(5);
        expect(all.filter(r => r.awayFlat).length).toBeGreaterThan(5);
        expect(all.filter(r => r.staleFcNote).length).toBeGreaterThan(20);
        expect(all.filter(r => r.shadow && typeof r.shadow.pct === 'number').length).toBeGreaterThan(5);
        if (process.env.PARITY_WRITE === '1') return;
        const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
        const diff = Object.keys(golden).filter(k => golden[k] !== got[k]);
        expect(Object.keys(got).sort()).toEqual(Object.keys(golden).sort());
        expect(diff).toEqual([]);
    }, 120000);

    it('records the belief and the generation it used: hedges and the rated output, as today', () => {
        if (process.env.PARITY_WRITE === '1') return;
        for (const [key, r] of Object.entries(results)) {
            const b: any = (r as any).belief, g: any = (r as any).generation;
            expect(b, key).toBeTruthy();
            expect(b.source).toBe('hedges');
            expect(b.sigma).toBeUndefined();
            expect(b.fcNow).toBe(r.projectedFcBeforeStorm);
            expect(g).toEqual({ ppmPerHourAtFull: Math.round(r.swgCapacityPpmPerDay / r.swgRunHours * 10000) / 10000, factor: 1, source: 'setting' });
        }
    });
});
