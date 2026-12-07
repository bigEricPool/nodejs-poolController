// The storm response acts only on a fall in salt since the last FC reading (controller/AutoSwgSaltHistory.ts recentDrop sinceMs,
// controller/AutoSwgService.ts stormSaltDropFor). Found on the 2026-11-20 to 12-05 trip: the cell's salt reading fell from 3300 to 2900 on 11-19/20,
// 40 lb of salt (about 399 ppm) was logged on 11-20 17:10Z, FC was tested at 17:25Z, and the reading came back to 3300. Counted from the 3300 before
// the fall, the reading looked 11% short of the 3699 expected, and from 11-24 the storm response ran the SWG 10 points higher for about 3.4 days.
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stormsalt-'));
vi.spyOn(process, 'cwd').mockReturnValue(dir);

import { saltHistory } from '../../controller/AutoSwgSaltHistory';
import { AutoSwgParams, ArchivedHistory, computeRecommendation, saltDropText, stormSaltDropFor } from '../../controller/AutoSwgService';

afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const H = 3600000, DAY = 86400000;
const at = (s: string) => new Date(s).getTime();

describe('recentDrop on the trip salt readings', () => {
    // The cell's readings as recorded on the Pi (one an hour), from 11-12 to 11-24 08:00Z.
    const steps: [string, number][] = [
        ['2026-11-12T00:00:00Z', 3300], ['2026-11-19T15:30:00Z', 3200], ['2026-11-19T18:30:00Z', 3100], ['2026-11-19T21:30:00Z', 3000],
        ['2026-11-20T12:31:00Z', 2900], ['2026-11-21T11:57:00Z', 3100], ['2026-11-21T17:57:00Z', 3200], ['2026-11-22T20:57:00Z', 3300],
    ];
    const now = at('2026-11-24T08:00:00Z');
    for (let t = at(steps[0][0]); t <= now; t += H) {
        let v = steps[0][1];
        for (const [s, x] of steps) if (at(s) <= t) v = x;
        saltHistory.record(v, t);
    }
    const additions = [{ ts: at('2026-11-20T17:10:00Z'), ppm: 399 }];
    const lastFc = at('2026-11-20T17:25:30Z');

    // 2026-12-07: logged salt starts the comparison again (SALT_SETTLE_DAYS after it); before, the level before the storm plus the 399 ppm stayed the
    // yardstick for three weeks and the note said "13% lower than expected" when the reading had slipped only 100 to 200 ppm since it settled
    it('finds no fall over the window once salt was added: the comparison starts again after it settles', () => {
        expect(saltHistory.recentDrop(now, additions)).toBeUndefined();
    });
    it('finds no fall since the last FC reading: the salt added explains the reading', () => {
        expect(saltHistory.recentDrop(now, additions, lastFc)).toBeUndefined();
    });
    it('days within SALT_SETTLE_DAYS after the salt are not the earlier level either', () => {
        // a day ending while the salt dissolves read 3100 to 3200: with it as the earlier level a later 3300 is no fall, and it is not used
        expect(saltHistory.recentDrop(at('2026-11-23T20:00:00Z'), additions)).toBeUndefined();
    });
    it('does report a real fall after the last FC reading', () => {
        const later = now + 3 * DAY;
        for (let t = now + H; t <= later; t += H) saltHistory.record(t > now + DAY ? 2900 : 3300, t);
        const d = saltHistory.recentDrop(later, additions, lastFc);
        expect(d).toBeDefined();
        expect(d.fromPpm).toBe(3300);
        expect(d.toPpm).toBe(2900);
        expect(d.addedPpm).toBeUndefined();
    });
});

describe('stormSaltDropFor and the salt note', () => {
    const lastFc = at('2026-11-20T17:25:30Z');
    const before = { fromPpm: 3300, toPpm: 3300, pct: 0.108, fromAt: '2026-11-19T08:00:00.000Z', toAt: '2026-11-24T08:00:00.000Z', addedPpm: 399 };
    const after = { fromPpm: 3300, toPpm: 2900, pct: 0.12, fromAt: '2026-11-22T08:00:00.000Z', toAt: '2026-11-27T08:00:00.000Z' };

    it('ignores a window drop whose earlier level is from before the last FC reading', () => {
        expect(stormSaltDropFor({ saltDrop: before }, lastFc)).toBeUndefined();
        expect(stormSaltDropFor({ saltDrop: after }, lastFc)).toBe(after);
    });
    it('uses the drop found for the reading, and nothing when none was found', () => {
        expect(stormSaltDropFor({ saltDrop: before, stormSaltDrop: undefined, stormSaltSince: new Date(lastFc).toISOString() }, lastFc)).toBeUndefined();
        expect(stormSaltDropFor({ saltDrop: before, stormSaltDrop: after, stormSaltSince: new Date(lastFc).toISOString() }, lastFc)).toBe(after);
    });
    it('checks the drop itself when it was found for an older reading than the one fetched', () => {
        const older = new Date(lastFc - 2 * DAY).toISOString();
        expect(stormSaltDropFor({ stormSaltDrop: before, stormSaltSince: older }, lastFc)).toBeUndefined();
    });
    it('says what the reading should be after logged salt, not that it fell from 3300 to 3300', () => {
        const t = saltDropText(before, 'UTC');
        expect(t).not.toMatch(/fell from about 3300 to 3300/);
        expect(t).toMatch(/about 399 ppm/);
        expect(t).toMatch(/should read about 3699 ppm/);
        expect(t).toMatch(/11% lower than expected/);
    });
});

describe('Away with a salt fall from before the last FC reading', () => {
    const SWG_PPM_PER_PCT = 3.2 / 100;
    const HTML = '<html><body></body></html>';
    const today = new Date(); today.setUTCHours(12, 0, 0, 0);
    const lastAt = today.getTime() - (today.getTime() > Date.now() ? DAY : 0) - 4 * DAY;
    const fc: { ts: Date; value: number }[] = [];
    for (let t = lastAt - 30 * DAY; t <= lastAt; t += 2 * DAY) fc.push({ ts: new Date(t), value: 9 });
    const archive: ArchivedHistory = { fc, swg: [{ ts: new Date(lastAt - 40 * DAY), pct: 0.66 / SWG_PPM_PER_PCT, hrs: 12, ppmPerDay: 0.66 }], cya: [{ ts: new Date(lastAt - 30 * DAY), value: 90 }], chlorine: [] };
    const base: AutoSwgParams = {
        shareCode: 'test', gallons: 12000, swgLbsPerDay: 1.47, swgStartTime: '07:00', swgStopTime: '19:00', timezone: 'UTC',
        windowDays: 14, targetFc: 10, targetPeriodsAbove: 3, targetPeriodsBelow: 1,
        projectionWeight: 0.65, projectionTaperStartDays: 5, projectionTaperEndDays: 14, troughFloor: true,
        storm: { apply: true, maxExtraPct: 10 },
        away: { active: true, normalTargetFc: 8.5, maintMultiplier: 2 },
    };
    const dropBefore = { fromPpm: 3300, toPpm: 3300, pct: 0.108, fromAt: new Date(lastAt - 2 * DAY).toISOString(), toAt: new Date().toISOString(), addedPpm: 399 };
    const dropAfter = { fromPpm: 3300, toPpm: 2900, pct: 0.12, fromAt: new Date(lastAt + 2 * DAY).toISOString(), toAt: new Date().toISOString() };

    it('adds no storm extra and says why (the trip case)', async () => {
        const r = await computeRecommendation(Object.assign({}, base, { saltDrop: dropBefore, stormSaltDrop: undefined, stormSaltSince: new Date(lastAt).toISOString() }), HTML, [], undefined, archive);
        expect(r.stormApplied).toBeFalsy();
        expect(r.awayFlat.extraPct).toBe(0);
        expect(r.saltNote).toMatch(/before the last FC reading/);
    });
    it('still adds the extra for a fall since the last FC reading', async () => {
        const r = await computeRecommendation(Object.assign({}, base, { saltDrop: dropAfter, stormSaltDrop: dropAfter, stormSaltSince: new Date(lastAt).toISOString() }), HTML, [], undefined, archive);
        expect(r.stormApplied).toBe(true);
        expect(r.awayFlat.extraPct).toBeGreaterThan(0);
    });
});

// The readings after the trip as recorded on the Pi: back to 3300 after the salt, 3400 at times from 11-27, then 3200 from 12-03 (the water cooling
// from about 78 to 74 F, and 0.75 in taken out on 12-06). A 100 to 200 ppm slip is not a dilution worth a note.
describe('recentDrop after the salt settled (to 2026-12-07)', () => {
    it('gives no note for a 100 to 200 ppm slip', async () => {
        const { SaltHistory } = await import('../../controller/AutoSwgSaltHistory') as any;
        const h = new SaltHistory();
        h.loaded = true;   // its own samples only, not the file the tests above saved
        h.lastSave = Infinity;   // and no file writes as it records (a save every simulated half hour made the test slow)
        const steps: [string, number][] = [
            ['2026-11-12T00:00:00Z', 3300], ['2026-11-19T21:30:00Z', 3000], ['2026-11-21T11:57:00Z', 3100], ['2026-11-22T20:57:00Z', 3300],
            ['2026-11-27T12:00:00Z', 3400], ['2026-11-30T00:00:00Z', 3300], ['2026-12-03T00:00:00Z', 3200],
        ];
        const now = at('2026-12-07T17:00:00Z');
        for (let t = at(steps[0][0]); t <= now; t += H) {
            let v = steps[0][1];
            for (const [s, x] of steps) if (at(s) <= t) v = x;
            h.record(v, t);
        }
        expect(h.recentDrop(now, [{ ts: at('2026-11-20T17:10:00Z'), ppm: 399 }])).toBeUndefined();
        // without the logged salt it would still see the storm's fall from 3300 before it
        const noAdd = h.recentDrop(at('2026-11-21T00:00:00Z'), []);
        expect(noAdd && noAdd.fromPpm).toBe(3300);
    });
});
