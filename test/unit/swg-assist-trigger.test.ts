// The moment a check works from (controller/SwgAssistTrigger.ts): the active model is asked as of the time the calculation was triggered, however long
// the calculation takes to reach it; the bench's check after the apply gets that same time; a bench check with no calculation in the last 10 minutes
// gets the time it runs; and the next calculation moves the time on.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { BENCH_TRIGGER_MS, CheckTrigger, makeEstimator } from '../../controller/SwgAssistTrigger';

const T = Date.UTC(2026, 10, 23, 15), MIN = 60000;
const clockAt = (t: number) => { const c = { t: t, now: () => c.t }; return c; };
const b = { lastFcMs: T - 5 * 3600000, fcNow: 8, burnPerDay: 2 };

describe('the moment a check works from', () => {
    it('the active model is asked as of the trigger time, though the calculation reaches it later; the bench check after the apply gets the same time', async () => {
        const clock = clockAt(T);
        const trigger = new CheckTrigger(clock.now);
        const triggerAt = trigger.begin();
        let asked: any[] = [];
        const est = makeEstimator(['model.fc.bench:sun', 'model.fc.bench:live'], triggerAt, {
            newestArchivedFc: () => b.lastFcMs, choose: (async (models: string[], asOf: number) => { asked.push([models, asOf]); return { skipped: [] }; }) as any
        });
        clock.t = T + 40000;   // reading PoolMath and the history took 40 s
        await est(b);
        expect(asked).toEqual([[['model.fc.bench:sun', 'model.fc.bench:live'], T]]);
        clock.t = T + 3 * MIN;  // the apply, then the bench's check
        expect(trigger.benchCheckTime()).toBe(T);
    });
    it('a bench check with no calculation in the last 10 minutes (a manual Apply much later) works from the time it runs', () => {
        const clock = clockAt(T);
        const trigger = new CheckTrigger(clock.now);
        expect(trigger.benchCheckTime()).toBe(T);   // no calculation yet
        trigger.begin();
        clock.t = T + BENCH_TRIGGER_MS - 1;
        expect(trigger.benchCheckTime()).toBe(T);
        clock.t = T + BENCH_TRIGGER_MS;
        expect(trigger.benchCheckTime()).toBe(T + BENCH_TRIGGER_MS);
    });
    it('the next calculation moves the time on', () => {
        const clock = clockAt(T);
        const trigger = new CheckTrigger(clock.now);
        trigger.begin();
        clock.t = T + 2 * 3600000;
        const second = trigger.begin();
        clock.t = second + MIN;
        expect([second, trigger.benchCheckTime()]).toEqual([T + 2 * 3600000, T + 2 * 3600000]);
    });
    it("the archive is brought up to date first when it does not have the calculation's newest test yet, and only then", async () => {
        let refreshed = 0, warned = '';
        const choose: any = async () => ({ skipped: [] });
        await makeEstimator(['m'], T, { newestArchivedFc: () => b.lastFcMs, refreshArchive: async () => { refreshed++; }, choose })(b);
        expect(refreshed).toBe(0);
        await makeEstimator(['m'], T, { newestArchivedFc: () => b.lastFcMs - 3600000, refreshArchive: async () => { refreshed++; }, choose })(b);
        expect(refreshed).toBe(1);
        // a failed refresh is reported and the models are still asked
        let asked = false;
        await makeEstimator(['m'], T, { newestArchivedFc: () => 0, refreshArchive: async () => { throw new Error('offline'); }, warn: m => { warned = m; }, choose: async () => { asked = true; return { skipped: [] }; } })(b);
        expect([asked, /offline/.test(warned)]).toEqual([true, true]);
    });
});
