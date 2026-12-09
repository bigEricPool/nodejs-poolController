// The settings stage 1 of the restructure plan adds (autoSwg.beliefMode, autoSwg.outputFactor): their defaults are today's behaviour, a config saved
// before them (an old backup) gets the defaults, values out of range are held to the limits, and the calculation records what it used.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));
vi.mock('../../app', () => ({ startPacketCapture: async () => {}, stopPacketCaptureAsync: async () => {} }));

import { AutoSwg } from '../../controller/Equipment';
import { AutoSwgParams, ArchivedHistory, computeRecommendation, outputFactorOf } from '../../controller/AutoSwgService';

const DAY = 86400000;
const HTML = '<html><body></body></html>';

describe('autoSwg.beliefMode and autoSwg.outputFactor', () => {
    it('gives a config saved before the settings (an old backup) the defaults, and keeps saved values', () => {
        const old: any = { autoSwg: { enabled: true, windowDays: 14 } };
        const a = new AutoSwg(old, 'autoSwg');
        expect(a.beliefMode).toBe('hedges');
        expect(a.outputFactor).toBe(1);
        expect(old.autoSwg.windowDays).toBe(14);
        const saved: any = { autoSwg: { beliefMode: 'uncertainty', outputFactor: 0.85 } };
        const b = new AutoSwg(saved, 'autoSwg');
        expect(b.beliefMode).toBe('uncertainty');
        expect(b.outputFactor).toBe(0.85);
    });

    it('holds values to what the calculation can use', () => {
        const a = new AutoSwg({ autoSwg: {} }, 'autoSwg');
        a.outputFactor = 3; expect(a.outputFactor).toBe(1.1);
        a.outputFactor = 0.1; expect(a.outputFactor).toBe(0.5);
        a.outputFactor = 'x' as any; expect(a.outputFactor).toBe(1);
        a.outputFactor = '0.9' as any; expect(a.outputFactor).toBe(0.9);
        a.beliefMode = 'other' as any; expect(a.beliefMode).toBe('hedges');
        expect(outputFactorOf(undefined)).toBe(1);
        expect(outputFactorOf(2)).toBe(1);
        expect(outputFactorOf(0.8)).toBe(0.8);
    });

    // FC tested every 2 days for 30 days, held at 8 by an SWG making what the pool burns
    const t0 = Date.UTC(2026, 10, 1, 12);
    const fc = [] as { ts: Date; value: number }[];
    for (let t = t0; t <= t0 + 30 * DAY; t += 2 * DAY) fc.push({ ts: new Date(t), value: 8 });
    const archive: ArchivedHistory = { fc, swg: [{ ts: new Date(t0 - 5 * DAY), pct: 40, hrs: 10, ppmPerDay: 1.5 }], cya: [{ ts: new Date(t0), value: 70 }], chlorine: [] };
    const base: AutoSwgParams = {
        shareCode: 'test', gallons: 15000, swgLbsPerDay: 1.47, swgStartTime: '07:00', swgStopTime: '17:00', timezone: 'UTC',
        windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, band: { low: 7, high: 10 }, asOf: new Date(t0 + 30 * DAY + 6 * 3600000),
    };

    it('scales the SWG output by the factor and records it; 1 changes nothing', async () => {
        const one = await computeRecommendation(Object.assign({}, base), HTML, [], undefined, archive);
        const same = await computeRecommendation(Object.assign({}, base, { outputFactor: 1 }), HTML, [], undefined, archive);
        const low = await computeRecommendation(Object.assign({}, base, { outputFactor: 0.8 }), HTML, [], undefined, archive);
        expect(one.generation).toEqual({ ppmPerHourAtFull: Math.round(one.swgCapacityPpmPerDay / 10 * 10000) / 10000, factor: 1, source: 'setting' });
        expect(same.recommendedPctForTarget).toBe(one.recommendedPctForTarget);
        expect(same.rationale).toEqual(one.rationale);
        expect(low.swgCapacityPpmPerDay).toBeCloseTo(one.swgCapacityPpmPerDay * 0.8, 10);
        expect(low.generation!.factor).toBe(0.8);
        expect(low.recommendedPct).toBeGreaterThan(one.recommendedPct);
        expect(low.rationale.some(l => l.includes('x an output factor of 0.8'))).toBe(true);
    });

    it("falls back to 'hedges' for 'uncertainty', which this build does not have, and says so", async () => {
        const h = await computeRecommendation(Object.assign({}, base), HTML, [], undefined, archive);
        const u = await computeRecommendation(Object.assign({}, base, { beliefMode: 'uncertainty' }), HTML, [], undefined, archive);
        expect(h.belief).toEqual({ fcNow: h.projectedFcBeforeStorm, source: 'hedges' });
        expect(u.belief).toEqual({ fcNow: h.projectedFcBeforeStorm, source: 'hedges', requested: 'uncertainty', fallback: 'uncertainty mode is not in this build' });
        expect(u.recommendedPctForTarget).toBe(h.recommendedPctForTarget);
        expect(u.rationale).toEqual(h.rationale);
    });
});
