// SWG Assist's shadow model (controller/SwgAssistShadow.ts, design section 15, shadow only): a chosen model's % is worked out beside the applied
// one and never changes it. The applied result with a shadow given must be the same as without, field for field; and each way the model's
// numbers can be unusable falls back with the reason.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AutoSwgParams, ArchivedHistory, computeRecommendation } from '../../controller/AutoSwgService';
import { fetchShadowInput, parseShadowModel, SHADOW_MAX_AGE_MS } from '../../controller/SwgAssistShadow';
import { CapabilityRegistry } from '../../controller/plugins/Registry';
import type { ControlInput } from '../../controller/plugins/HostApi';

const DAY = 86400000;
const HTML = '<html><body></body></html>';   // no cards: the history comes from the archive below

// The same deterministic history as swg-assist-calc-golden.test.ts.
function makeHistory(): ArchivedHistory {
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const end = Date.now() - 2 * 3600000;
    const start = end - 300 * DAY;
    const fc: { ts: Date; value: number }[] = [], swg: ArchivedHistory['swg'] = [], temp: { ts: Date; value: number }[] = [];
    const chlorine: ArchivedHistory['chlorine'] = [];
    let t = start, fcVal = 8;
    while (t < end) {
        fcVal = Math.max(4, Math.min(12, fcVal + (rnd() - 0.5) * 3));
        fc.push({ ts: new Date(t), value: Math.round(fcVal * 2) / 2 });
        temp.push({ ts: new Date(t), value: Math.round(70 + 15 * Math.sin((t - start) / (300 * DAY) * Math.PI) + rnd() * 3) });
        t += (2 + rnd() * 2) * DAY + Math.round(rnd() * 600) * 60000;
    }
    t = start - 5 * DAY;
    while (t < end) {
        const pct = Math.round(20 + rnd() * 50);
        swg.push({ ts: new Date(t), pct: pct, hrs: 10, ppmPerDay: Math.round(pct / 100 * 3.2 * 10) / 10 });
        t += (3 + rnd() * 5) * DAY + Math.round(rnd() * 300) * 60000;
    }
    for (let i = 1; i < 6; i++) chlorine.push({ ts: new Date(start + i * 47 * DAY + 3600000), percent: 10, ml: 1500 + i * 200 });
    return { fc, swg, cya: [{ ts: new Date(start), value: 70 }], chlorine, temp };
}
const archive = makeHistory();

// The live setup: range control 7 to 10, peak cap, integral, scaled bias.
const bandParams: AutoSwgParams = {
    shareCode: 'test', gallons: 15000, swgLbsPerDay: 1.47, swgStartTime: '07:00', swgStopTime: '17:00', timezone: 'America/New_York',
    windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, sunriseTime: '06:45', sunsetTime: '17:10',
    projectionWeight: 0.65, projectionTaperStartDays: 3, projectionTaperEndDays: 0, overshootPpmPerDay: 0.1, troughFloor: true, nightBurnRatio: 0.5,
    band: { low: 7, high: 10, peakCap: true, integral: 0.5, scaledBias: true },
};
const targetParams: AutoSwgParams = Object.assign({}, bandParams, { band: undefined });

const withoutShadow = (r: any) => { const c = Object.assign({}, r); delete c.shadow; return c; };
const lastReadingBefore = (t: number) => archive.fc.filter(e => e.ts.getTime() <= t).pop()!;

describe('the shadow model never changes the applied result', () => {
    it('with a model input (its own numbers, or quite different ones), every field but `shadow` is the same as without', async () => {
        const fcTimes = archive.fc.map(e => e.ts.getTime());
        // as of an hour, a day and two days after many readings, and now
        const asOfs: Date[] = [new Date(Date.now())];
        for (let i = 10; i < fcTimes.length - 2; i += 4) for (const h of [1, 24, 47]) asOfs.push(new Date(fcTimes[i] + h * 3600000));
        let shadows = 0, differ = 0;
        for (const params of [bandParams, targetParams]) {
            for (const asOf of asOfs) {
                const base = await computeRecommendation(Object.assign({}, params, { asOf }), HTML, [], undefined, archive);
                const r = lastReadingBefore(asOf.getTime());
                for (const [fcNow, burn] of [[base.projectedCurrentFc, base.avgConsumptionPpmPerDay], [base.projectedCurrentFc + 2.5, base.avgConsumptionPpmPerDay * 1.4], [Math.max(0, base.projectedCurrentFc - 3), 0.2]]) {
                    const input: ControlInput = { run: asOf.getTime() - 1800000, fromReading: { t: r.ts.getTime(), fc: r.value }, fcNow: fcNow, burnPerDay: burn, horizonHours: 72, basis: 'test v1' };
                    const out = await computeRecommendation(Object.assign({}, params, { asOf, shadow: { model: 'model.fc.test', input: input } }), HTML, [], undefined, archive);
                    expect(withoutShadow(out)).toEqual(base);
                    expect(out.shadow!.appliedPct).toBe(base.recommendedPctForTarget);
                    if (params.band) {
                        expect(typeof out.shadow!.pct).toBe('number');
                        if (out.shadow!.pct !== out.shadow!.appliedPct) differ++;
                        shadows++;
                    }
                    else expect(out.shadow!.fallback).toMatch(/range control is not in use/);
                }
            }
        }
        expect(shadows).toBeGreaterThan(100);
        expect(differ).toBeGreaterThan(10);   // the shadow really is worked out from the model's numbers
    }, 300000);

    it('given the built-in numbers, the shadow % is the applied % (to the rounding of the FC and burn in the result)', async () => {
        for (const i of [20, 40, 60]) {
            const asOf = new Date(archive.fc[i].ts.getTime() + 5 * 3600000);
            const base = await computeRecommendation(Object.assign({}, bandParams, { asOf }), HTML, [], undefined, archive);
            const r = lastReadingBefore(asOf.getTime());
            const input: ControlInput = { run: asOf.getTime(), fromReading: { t: r.ts.getTime(), fc: r.value }, fcNow: base.projectedCurrentFc, burnPerDay: base.avgConsumptionPpmPerDay, horizonHours: 72, basis: 'b' };
            const out = await computeRecommendation(Object.assign({}, bandParams, { asOf, shadow: { model: 'model.fc.test', input } }), HTML, [], undefined, archive);
            const near = Math.abs(out.shadow!.pct! - out.shadow!.appliedPct!) <= 1;
            // The result's FC and burn are rounded to 0.01. The history is built from the clock, so on some runs the rounded FC sits on a decision edge
            // of range control (2026-12-08 CI: FC 7.06 gave boost 58%, FC 7.065 hold 37% as applied). Then some point within the rounding must give
            // the applied %.
            let withinRounding = near;
            for (const df of [-0.005, 0.005]) for (const db of [-0.005, 0.005]) {
                if (withinRounding) break;
                const edge = Object.assign({}, input, { fcNow: input.fcNow + df, burnPerDay: input.burnPerDay + db });
                const o = await computeRecommendation(Object.assign({}, bandParams, { asOf, shadow: { model: 'model.fc.test', input: edge } }), HTML, [], undefined, archive);
                withinRounding = Math.abs(o.shadow!.pct! - o.shadow!.appliedPct!) <= 1;
            }
            expect(withinRounding).toBe(true);
        }
    }, 60000);

    it('an input from another reading is not used, and says so', async () => {
        const asOf = new Date(archive.fc[30].ts.getTime() + 3600000);
        const prev = archive.fc[29];
        const input: ControlInput = { run: asOf.getTime(), fromReading: { t: prev.ts.getTime(), fc: prev.value }, fcNow: 8, burnPerDay: 2, horizonHours: 72, basis: 'b' };
        const out = await computeRecommendation(Object.assign({}, bandParams, { asOf, shadow: { model: 'model.fc.test', input } }), HTML, [], undefined, archive);
        expect(out.shadow!.pct).toBeUndefined();
        expect(out.shadow!.fallback).toMatch(/not the one SWG Assist uses/);
    });

    it('a fetch that fell back carries its reason into the record', async () => {
        const asOf = new Date(archive.fc[30].ts.getTime() + 3600000);
        const out = await computeRecommendation(Object.assign({}, bandParams, { asOf, shadow: { model: 'model.fc.x', fallback: 'model.fc.x is not installed' } }), HTML, [], undefined, archive);
        expect(out.shadow).toMatchObject({ model: 'model.fc.x', fallback: 'model.fc.x is not installed' });
    });
});

// 2026-12-08: the shadow read the line of the last check, 8 to 12 hours old at every scheduled check, and fell back each time. On a live check it is now
// asked like the active model: once the newest test is known, with the built-in numbers, and what it gives is recorded.
describe('the shadow model asked at the check (shadowEstimator)', () => {
    it('is asked with the newest test and the built-in numbers, its numbers are recorded, and the applied result is unchanged', async () => {
        const base = await computeRecommendation(Object.assign({}, bandParams), HTML, [], undefined, archive);
        let given: any;
        const out = await computeRecommendation(Object.assign({}, bandParams, { shadowEstimator: async (b: any) => {
            given = b;
            const input: ControlInput = { run: Date.now(), fromReading: { t: b.lastFcMs, fc: base.mostRecentFc!.value }, fcNow: b.fcNow + 2, burnPerDay: b.burnPerDay * 1.5, horizonHours: 72, basis: 'sun-45 v1' };
            return { model: 'model.fc.bench:sun-45', input: input };
        } }), HTML, [], undefined, archive);
        expect(given.lastFcMs).toBe(new Date(base.mostRecentFc!.ts).getTime());
        expect(given.fcNow).toBeCloseTo(base.projectedCurrentFc, 1);
        expect(given.burnPerDay).toBeCloseTo(base.avgConsumptionPpmPerDay, 1);
        expect(out.shadow).toMatchObject({ model: 'model.fc.bench:sun-45', basis: 'sun-45 v1', appliedPct: base.recommendedPctForTarget });
        expect(out.shadow!.fallback).toBeUndefined();
        expect(typeof out.shadow!.pct).toBe('number');
        expect(out.shadow!.fcNow).toBeCloseTo(base.projectedCurrentFc + 2, 1);
        // two live runs differ in their clock fields only: compare what the check decides
        const pick = (r: any) => ({ pct: r.recommendedPctForTarget, maint: r.recommendedPct, fc: r.projectedCurrentFc, burn: r.avgConsumptionPpmPerDay, mode: r.details && r.details.bandMode, target: r.targetFcUsed });
        expect(pick(out)).toEqual(pick(base));
        expect((out as any).inputs && (out as any).inputs.shadowEstimator).toBeUndefined();
    }, 60000);

    it('a model that could not be used, or a failed call, is recorded with the reason', async () => {
        const no = await computeRecommendation(Object.assign({}, bandParams, { shadowEstimator: async () => ({ model: 'model.fc.bench:sun-45', fallback: 'it started from the test of 12-05' }) }), HTML, [], undefined, archive);
        expect(no.shadow).toMatchObject({ model: 'model.fc.bench:sun-45', fallback: 'it started from the test of 12-05' });
        const bad = await computeRecommendation(Object.assign({}, bandParams, { shadow: { model: 'model.fc.bench:sun-45' }, shadowEstimator: async () => { throw new Error('boom'); } }), HTML, [], undefined, archive);
        expect(bad.shadow).toMatchObject({ model: 'model.fc.bench:sun-45', fallback: 'its estimate failed: boom' });
    }, 60000);

    it('is not asked on a check as of the past (a replay or a simulation)', async () => {
        let asked = false;
        const asOf = new Date(archive.fc[30].ts.getTime() + 3600000);
        const out = await computeRecommendation(Object.assign({}, bandParams, { asOf, shadowEstimator: async () => { asked = true; return { model: 'm', fallback: 'x' }; } }), HTML, [], undefined, archive);
        expect(asked).toBe(false);
        expect(out.shadow).toBeUndefined();
    });
});

describe("reading the model's control input", () => {
    const T = Date.UTC(2026, 10, 10, 15);
    const good = (): ControlInput => ({ run: T - 3600000, fromReading: { t: T - DAY, fc: 8 }, fcNow: 7.4, burnPerDay: 2.1, horizonHours: 72, basis: 'v' });
    const reg = (impl: any, version = '1.1', ready: () => true | string = () => true) => {
        const r = new CapabilityRegistry(0);
        r.provide('pool-assist', { id: 'model.fc.bench', kind: 'model', version: version, ready: ready, impl: impl });
        return r;
    };
    it('the model id and variant', () => {
        expect(parseShadowModel('model.fc.bench:main')).toEqual({ id: 'model.fc.bench', variant: 'main' });
        expect(parseShadowModel('model.fc.bench')).toEqual({ id: 'model.fc.bench', variant: undefined });
        expect(parseShadowModel('')).toBeUndefined();
        expect(parseShadowModel('source.weather.hours')).toBeUndefined();
    });
    it('a good input is used, asked for with the variant', () => {
        let asked: any[] = [];
        const f = fetchShadowInput('model.fc.bench:main', T, reg({ controlInput: (a: number, v: string) => { asked = [a, v]; return good(); } }));
        expect(f.fallback).toBeUndefined();
        expect(f.input).toEqual(good());
        expect(asked).toEqual([T, 'main']);
    });
    it('each way it cannot be used gives a reason', () => {
        const why = (r: CapabilityRegistry, clock?: () => number) => fetchShadowInput('model.fc.bench', T, r, clock).fallback;
        expect(why(new CapabilityRegistry(0))).toMatch(/is not installed/);
        expect(why(reg({ controlInput: good }, '1.1', () => 'the bench is off'))).toMatch(/not available: the bench is off/);
        expect(why(reg({ runs: () => [] }, '1.0'))).toMatch(/gives no control input \(1.1 needed\)/);
        expect(why(reg({ controlInput: () => undefined }))).toMatch(/no control input yet/);   // also what the host's guard gives for a throw
        expect(why(reg({ controlInput: () => { throw new Error('boom'); } }))).toMatch(/failed: boom/);
        let t = 0;
        expect(why(reg({ controlInput: () => { t += 400; return good(); } }), () => t)).toMatch(/took 400 ms/);
        expect(why(reg({ controlInput: () => Object.assign(good(), { run: T - SHADOW_MAX_AGE_MS - 60000 }) }))).toMatch(/hours old/);
        expect(why(reg({ controlInput: () => Object.assign(good(), { fcNow: 25 }) }))).toMatch(/outside 0 to 20/);
        expect(why(reg({ controlInput: () => Object.assign(good(), { burnPerDay: -1 }) }))).toMatch(/outside 0 to 10/);
        expect(why(reg({ controlInput: () => Object.assign(good(), { burnPerDay: NaN }) }))).toMatch(/incomplete/);
        expect(why(reg({ controlInput: good }))).toBeUndefined();
    });
});
