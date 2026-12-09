// SWG Assist's cleaned test set (controller/SwgAssistTests.ts, AutoSwgService.cleanTestSetAsOf), as the plugin host gives it (shared.cleanTests):
// the tests known at asOf, each with the flags the calculation's own cleaning gives it.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { AutoSwgParams, ArchivedHistory, cleanTestSetAsOf, computeRecommendation } from '../../controller/AutoSwgService';
import { onTestStep } from '../../controller/SwgAssistTests';

const DAY = 86400000, H = 3600000;
const HTML = '<html><body></body></html>';
const t0 = Date.UTC(2026, 10, 1, 16);
// FC held at 8 by an SWG making about what the pool burns; a jump of 7 ppm nothing explains on day 8, and 10% liquid chlorine logged on day 12
const fc = [8, 8, 7.5, 8, 15, 8.5, 8, 9.5, 8].map((v, i) => ({ ts: new Date(t0 + i * 2 * DAY), value: v }));
fc.push({ ts: new Date(t0 + 18 * DAY), value: 7.8 });
const archive: ArchivedHistory = {
    fc, swg: [{ ts: new Date(t0 - 5 * DAY), pct: 40, hrs: 10, ppmPerDay: 1.9 }], cya: [{ ts: new Date(t0 + DAY), value: 70 }],
    chlorine: [{ ts: new Date(t0 + 12 * DAY + 2 * H), percent: 10, ml: 1500 }]
};
const params: AutoSwgParams = {
    shareCode: 'test', gallons: 15000, swgLbsPerDay: 1.47, swgStartTime: '07:00', swgStopTime: '17:00', timezone: 'UTC',
    windowDays: 14, targetFc: 8.5, targetPeriodsAbove: 1, targetPeriodsBelow: 1, fcAnomalyTolerancePpm: 2, superChlorRuns: [], powerEvents: [], faultHours: [],
};

describe('the cleaned test set', () => {
    it('flags the anomaly, credits the liquid chlorine and marks the 0.5 step, as the calculation cleans them', async () => {
        const set = await cleanTestSetAsOf(Object.assign({}, params, { asOf: new Date(t0 + 19 * DAY) }), HTML, [], archive);
        const fcs = set.filter(x => x.kind === 'fc');
        expect(fcs.length).toBe(10);
        expect(fcs.filter(x => x.anomaly).map(x => x.t)).toEqual([t0 + 8 * DAY]);
        expect(fcs.find(x => x.t === t0 + 14 * DAY)!.creditedPpm).toBeCloseTo(1500 * 0.1 * 1e6 / (15000 * 3785.411784), 2);
        expect(fcs.filter(x => x.creditedPpm).length).toBe(1);
        expect(fcs.filter(x => !x.onStep).map(x => x.value)).toEqual([7.8]);
        expect(set.filter(x => x.kind === 'cya')).toEqual([{ t: t0 + DAY, kind: 'cya', value: 70, onStep: true }]);
        // the same intervals the calculation leaves out
        let rows: any[] = [];
        await computeRecommendation(Object.assign({}, params, { asOf: new Date(t0 + 19 * DAY), onIntervals: (r: any[]) => { rows = r; } }), HTML, [], undefined, archive);
        expect(rows.filter(r => r.suspect).map(r => r.t2.getTime())).toEqual(fcs.filter(x => x.anomaly).map(x => x.t));
    });
    it('knows only the tests logged by asOf', async () => {
        const set = await cleanTestSetAsOf(Object.assign({}, params, { asOf: new Date(t0 + 7 * DAY) }), HTML, [], archive);
        expect(set.filter(x => x.kind === 'fc').map(x => x.t)).toEqual([0, 1, 2, 3].map(i => t0 + i * 2 * DAY));
        expect(set.some(x => x.anomaly)).toBe(false);
    });
    it('the 0.5 ppm step', () => {
        expect([8, 7.5, 0, 12.5].every(onTestStep)).toBe(true);
        expect([7.8, 8.25, NaN].some(onTestStep)).toBe(false);
    });
});
