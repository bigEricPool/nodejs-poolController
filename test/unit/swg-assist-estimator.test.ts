// SWG Assist's active model (controller/SwgAssistEstimator.ts): the chosen model's FC now and burn drive every decision, the backup model and then
// the built-in calculation stand in when it cannot be used, and each check records which one drove it and why the others did not.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AutoSwgParams, ArchivedHistory, computeRecommendation } from '../../controller/AutoSwgService';
import { chooseEstimate, EstimateChoice, fetchEstimate, parseModelRef } from '../../controller/SwgAssistEstimator';
import { CapabilityRegistry } from '../../controller/plugins/Registry';

const DAY = 86400000, H = 3600000;
const HTML = '<html><body></body></html>';

function makeHistory(): ArchivedHistory {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const end = Date.now() - 5 * H;
    const start = end - 120 * DAY;
    const fc: { ts: Date; value: number }[] = [], swg: ArchivedHistory['swg'] = [];
    let t = start, v = 8;
    while (t < end) { v = Math.max(5, Math.min(11, v + (rnd() - 0.5) * 2.5)); fc.push({ ts: new Date(t), value: Math.round(v * 2) / 2 }); t += (2 + rnd()) * DAY; }
    fc.push({ ts: new Date(end), value: 8.5 });
    t = start - 5 * DAY;
    while (t < end) { const pct = Math.round(25 + rnd() * 40); swg.push({ ts: new Date(t), pct: pct, hrs: 10, ppmPerDay: Math.round(pct / 100 * 3.2 * 10) / 10 }); t += (4 + rnd() * 4) * DAY; }
    return { fc, swg, cya: [{ ts: new Date(start), value: 70 }], chlorine: [], temp: [] };
}
const archive = makeHistory();
const lastFc = archive.fc[archive.fc.length - 1];

const bandParams: AutoSwgParams = {
    shareCode: 'test', gallons: 15000, swgLbsPerDay: 1.47, swgStartTime: '07:00', swgStopTime: '17:00', timezone: 'America/New_York',
    windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, sunriseTime: '06:45', sunsetTime: '17:10',
    projectionWeight: 0.65, projectionTaperStartDays: 3, projectionTaperEndDays: 0, overshootPpmPerDay: 0.1, troughFloor: true, nightBurnRatio: 0.5,
    band: { low: 7, high: 10, peakCap: true, integral: 0.5, scaledBias: true },
};
const targetParams: AutoSwgParams = Object.assign({}, bandParams, { band: undefined });

const reg = (estimate: (asOf: number, variant?: string) => any, version = '1.2', extra: any = {}) => {
    const r = new CapabilityRegistry(0);
    r.provide('pool-assist', { id: 'model.fc.bench', kind: 'model', version: version, ready: () => true, impl: Object.assign({ estimate: estimate }, extra) });
    return r;
};

describe('the model names', () => {
    it('a variant, optionally pinned to a version', () => {
        expect(parseModelRef('model.fc.bench:sun-cya-30')).toEqual({ id: 'model.fc.bench', variant: 'sun-cya-30', version: undefined });
        expect(parseModelRef('model.fc.bench:live@2')).toEqual({ id: 'model.fc.bench', variant: 'live', version: 2 });
        expect(parseModelRef('model.fc.bench')).toBeUndefined();
        expect(parseModelRef('')).toBeUndefined();
    });
});

describe('asking the models in turn', () => {
    const T = Date.UTC(2026, 10, 20, 15);
    const b = { lastFcMs: T - DAY, fcNow: 8, burnPerDay: 2 };
    const est = (o: any = {}) => Object.assign({ run: T, fromReading: { t: T - DAY, fc: 8.5 }, fcNow: 7.8, burnPerDay: 2.3, horizonHours: 72, basis: 'sun v3', version: 3, points: [{ t: T + H, fc: 7.7 }] }, o);
    it('the active model is used when it can be, asked for its variant as of the check', async () => {
        let asked: any[] = [];
        const c = await chooseEstimate(['model.fc.bench:sun', 'model.fc.bench:live'], T, b, reg(async (a: number, v: string) => { asked.push([a, v]); return est(); }));
        expect(asked).toEqual([[T, 'sun']]);
        expect([c.model, c.basis, c.version, c.input!.fcNow, c.skipped]).toEqual(['model.fc.bench:sun', 'sun v3', 3, 7.8, []]);
        expect(c.points).toEqual([{ t: T + H, fc: 7.7 }]);
    });
    it('the backup model stands in, with the reason the active one was not used', async () => {
        const c = await chooseEstimate(['model.fc.bench:sun', 'model.fc.bench:live'], T, b,
            reg(async (a: number, v: string) => v === 'sun' ? est({ fromReading: { t: T - 2 * DAY, fc: 9 } }) : est({ basis: 'live v2', version: 2 })));
        expect(c.model).toBe('model.fc.bench:live');
        expect(c.skipped).toEqual([{ model: 'model.fc.bench:sun', reason: expect.stringMatching(/not the newest one/) }]);
    });
    it('neither: the built-in calculation, with both reasons', async () => {
        const c = await chooseEstimate(['model.fc.bench:sun', 'model.fc.bench:live'], T, b, reg(async () => ({ unavailable: 'the Model Bench is off' })));
        expect(c.model).toBeUndefined();
        expect(c.skipped.map(x => x.reason)).toEqual(['the Model Bench is off', 'the Model Bench is off']);
    });
    it('each way a model cannot be used says why', async () => {
        const why = async (r: CapabilityRegistry, model = 'model.fc.bench:sun', ms?: number) => (await fetchEstimate(model, T, b, r, ms)).reason;
        expect(await why(new CapabilityRegistry(0))).toMatch(/not installed/);
        expect(await why(reg(async () => est(), '1.1'))).toMatch(/1\.2 needed/);
        expect(await why(reg(() => new Promise(() => {})), 'model.fc.bench:sun', 50)).toMatch(/did not answer within/);
        expect(await why(reg(async () => { throw new Error('boom'); }))).toMatch(/no estimate|boom/);
        expect(await why(reg(async () => est({ fcNow: NaN })))).toMatch(/incomplete/);
        expect(await why(reg(async () => est({ run: T - 6 * H })))).toMatch(/not of this check/);
        expect(await why(reg(async () => est({ fcNow: 25 })))).toMatch(/outside 0 to 20/);
        expect(await why(reg(async () => est({ fcNow: 11.5 })))).toMatch(/more than 3 ppm from the built-in/);
        expect(await why(reg(async () => est({ burnPerDay: 4.5 })))).toMatch(/more than 2\.00 from the built-in/);
        expect(await why(reg(async () => est()), 'model.fc.bench:sun@2')).toMatch(/pinned to version 2.*now at version 3/);
        expect(await why(reg(async () => est()), 'model.fc.bench:sun@3')).toBeUndefined();
    });
});

describe('the check with an active model', () => {
    const chosen = (fcNow: number, burn: number): EstimateChoice => ({
        model: 'model.fc.bench:sun', basis: 'sun v3', version: 3, skipped: [],
        input: { run: Date.now(), fromReading: { t: lastFc.ts.getTime(), fc: lastFc.value }, fcNow: fcNow, burnPerDay: burn, horizonHours: 72, basis: 'sun v3' },
        points: [{ t: Date.now() + 6 * H, fc: 9.5 }, { t: Date.now() + 30 * H, fc: 9.0 }]
    });
    it("its numbers drive range control and the target, and the built-in ones are kept beside them", async () => {
        for (const params of [bandParams, targetParams]) {
            const base = await computeRecommendation(Object.assign({}, params), HTML, [], undefined, archive);
            let given: any;
            const fcNow = Math.max(0, base.projectedCurrentFc - 1.5), burn = base.avgConsumptionPpmPerDay + 0.8;
            const out = await computeRecommendation(Object.assign({}, params, { estimator: async (b: any) => { given = b; return chosen(fcNow, burn); } }), HTML, [], undefined, archive);
            expect(given.lastFcMs).toBe(lastFc.ts.getTime());
            expect(given.fcNow).toBeCloseTo(base.projectedCurrentFc, 1);
            expect(out.projectedCurrentFc).toBeCloseTo(fcNow, 2);
            expect(out.avgConsumptionPpmPerDay).toBeCloseTo(burn, 2);
            expect(out.recommendedPct).toBeGreaterThan(base.recommendedPct);           // more burn: a higher maintenance %
            expect(out.recommendedPctForTarget).toBeGreaterThan(base.recommendedPctForTarget);   // lower FC and more burn: more chlorine
            expect(out.control).toMatchObject({ model: 'model.fc.bench:sun', basis: 'sun v3', version: 3, builtIn: { fcNow: base.projectedCurrentFc, burnPerDay: base.avgConsumptionPpmPerDay } });
            expect(out.rationale.some(x => /^Active model sun v3:/.test(x))).toBe(true);
            expect((out.inputs as any).estimator).toBeUndefined();
        }
    }, 60000);
    it('given the built-in numbers, the result is the same as without a model', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date());
        const base = await computeRecommendation(Object.assign({}, bandParams), HTML, [], undefined, archive);
        const out = await computeRecommendation(Object.assign({}, bandParams, { estimator: async (b: any) => chosen(b.fcNow, b.burnPerDay) }), HTML, [], undefined, archive);
        const strip = (r: any) => { const c = Object.assign({}, r); delete c.control; delete c.rationale; delete c.bandReachAt; delete c.bandStepAt; return c; };
        vi.useRealTimers();
        expect(strip(out)).toEqual(strip(base));
    }, 60000);
    // 2026-12-07: the step to the maintenance % (if no check runs before it) waits for the projection to fall to the top of the range, not the point
    // target's deadline a run period away
    it('holding 0% above the range, the step waits for the line of the active model to reach the top of the range', async () => {
        const now = Date.now();
        const line = (pts: [number, number][]): EstimateChoice => Object.assign(chosen(14, 1.1), { points: pts.map(([h, fc]) => ({ t: now + h * H, fc: fc })) });
        const hits = await computeRecommendation(Object.assign({}, bandParams, { estimator: async () => line([[6, 13.5], [30, 10.4], [42, 9.9], [60, 9.2]]) }), HTML, [], undefined, archive);
        expect(hits.bandMode).toBe('coast');
        expect(new Date(hits.bandStepAt!).getTime()).toBe(now + 42 * H);
        // the line ends above the top: carried on at the model's burn (2 ppm over at 1.1 ppm/day is about 44 hours), but not past the 3-day limit of a test in range
        const beyond = await computeRecommendation(Object.assign({}, bandParams, { estimator: async () => line([[6, 13.5], [30, 12.5], [48, 12]]) }), HTML, [], undefined, archive);
        expect(new Date(beyond.bandStepAt!).getTime()).toBe(new Date(beyond.bandStaleAt!).getTime());
        expect(new Date(beyond.bandStaleAt!).getTime()).toBe(lastFc.ts.getTime() + 3 * DAY);
        // after a test above the range the hold may last 8 days after it, so the carried-on line decides
        const longer = await computeRecommendation(Object.assign({}, bandParams, { band: Object.assign({}, bandParams.band, { highHoldDays: 8 }), estimator: async () => line([[6, 13.5], [30, 12], [48, 10.7]]) }), HTML, [], undefined,
            Object.assign({}, archive, { fc: archive.fc.slice(0, -1).concat([{ ts: lastFc.ts, value: 16 }]) }));
        const step = new Date(longer.bandStepAt!).getTime();
        expect(step).toBeGreaterThan(now + 48 * H + 14 * H);
        expect(step).toBeLessThan(now + 48 * H + 17 * H);
    }, 60000);
    it("Away protection's flat % is the model's maintenance % times the multiplier", async () => {
        const away = Object.assign({}, bandParams, { away: { active: true, normalTargetFc: 8.5, maintMultiplier: 1.5 } });
        const base = await computeRecommendation(Object.assign({}, away), HTML, [], undefined, archive);
        const burn = base.avgConsumptionPpmPerDay * 1.5;
        const out = await computeRecommendation(Object.assign({}, away, { estimator: async () => chosen(base.projectedCurrentFc, burn) }), HTML, [], undefined, archive);
        expect(out.awayFlat!.burnPpmPerDay).toBeGreaterThan(base.awayFlat!.burnPpmPerDay * 1.4);
        expect(out.awayFlat!.basePct).toBeGreaterThan(base.awayFlat!.basePct);
    }, 60000);
    it('with no model usable, the built-in numbers are used and the reasons recorded', async () => {
        const base = await computeRecommendation(Object.assign({}, bandParams), HTML, [], undefined, archive);
        const out = await computeRecommendation(Object.assign({}, bandParams, { estimator: async () => ({ skipped: [{ model: 'model.fc.bench:sun', reason: 'the Model Bench is off' }] }) }), HTML, [], undefined, archive);
        expect(out.recommendedPctForTarget).toBe(base.recommendedPctForTarget);
        expect(out.control).toMatchObject({ model: undefined, skipped: [{ model: 'model.fc.bench:sun', reason: 'the Model Bench is off' }] });
        expect(out.rationale.some(x => /No model's numbers could be used/.test(x))).toBe(true);
    }, 60000);
    it('the past calculations (asOf: the reports, the projection log) never ask a model', async () => {
        let asked = false;
        await computeRecommendation(Object.assign({}, bandParams, { asOf: new Date(lastFc.ts.getTime() + H), estimator: async () => { asked = true; return { skipped: [] }; } }), HTML, [], undefined, archive);
        expect(asked).toBe(false);
    }, 60000);
});
// FC model contract 1.4: a model may give its generation and trust beside its numbers. SWG Assist logs them with the check and uses neither.
describe('the generation and trust a model gives (contract 1.4)', () => {
    const T = Date.UTC(2026, 10, 20, 15);
    const b = { lastFcMs: T - DAY, fcNow: 8, burnPerDay: 2 };
    const est = (o: any = {}) => Object.assign({ run: T, fromReading: { t: T - DAY, fc: 8.5 }, fcNow: 7.8, burnPerDay: 2.3, horizonHours: 72, basis: 'sun v3', version: 3 }, o);
    const generation = { ppmPerHourAtFull: 0.55, outputFactor: 0.9, fitFrom: T - 60 * DAY, n: 14 };
    const trust = { version: 2, bins: [{ ageDays: [0, 1], n: 20, q50: 0.4, q90: 1.1, sigma: 0.7 }, { ageDays: [1, 2], n: 3, q50: 0.6, q90: 1.6, sigma: 1.0 }], bias: -0.1, scoredFrom: T - 90 * DAY };
    it('passes them on for the log, numbers only, and leaves them out when a model gives none or gives them malformed', async () => {
        const c = await chooseEstimate(['model.fc.bench:sun'], T, b, reg(async () => est({ generation: generation, trust: trust })));
        expect(c.generation).toEqual(generation);
        expect(c.trust).toEqual(trust);
        const none = await chooseEstimate(['model.fc.bench:sun'], T, b, reg(async () => est()));
        expect(none.input!.fcNow).toBe(7.8);
        expect('generation' in none || 'trust' in none).toBe(false);
        const bad = await chooseEstimate(['model.fc.bench:sun'], T, b, reg(async () => est({ generation: { ppmPerHourAtFull: 'x' }, trust: { bins: [{ ageDays: [0], n: 1 }] } })));
        expect(bad.input!.fcNow).toBe(7.8);
        expect(bad.generation).toBeUndefined();
        expect(bad.trust).toBeUndefined();
    });
    it('the check logs them in control and works out everything else as without them', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date());
        const choice = (bn: any, extra: any = {}): EstimateChoice => Object.assign({
            model: 'model.fc.bench:sun', basis: 'sun v3', version: 3, skipped: [],
            input: { run: Date.now(), fromReading: { t: lastFc.ts.getTime(), fc: lastFc.value }, fcNow: bn.fcNow - 0.5, burnPerDay: bn.burnPerDay + 0.3, horizonHours: 72, basis: 'sun v3' }
        }, extra);
        const plain = await computeRecommendation(Object.assign({}, bandParams, { estimator: async (bn: any) => choice(bn) }), HTML, [], undefined, archive);
        const logged = await computeRecommendation(Object.assign({}, bandParams, { estimator: async (bn: any) => choice(bn, { generation: generation, trust: trust }) }), HTML, [], undefined, archive);
        vi.useRealTimers();
        expect(logged.control!.generation).toEqual(generation);
        expect(logged.control!.trust).toEqual(trust);
        const c = Object.assign({}, logged.control); delete c.generation; delete c.trust;
        expect(Object.assign({}, logged, { control: c })).toEqual(plain);
        expect(logged.generation).toEqual(plain.generation);   // the check's own generation stays the setting's
    }, 60000);
});
