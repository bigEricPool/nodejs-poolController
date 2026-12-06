// njsPC's own capabilities (controller/plugins/PoolAssist.ts registerNjsCapabilities): the sources, the built-in projection and SWG Assist, and
// their readiness from the setup (a chlorinator, a location, a share code or archived tests, SWG Assist on). njsPC's state is stood in for.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CapabilityRegistry } from '../../controller/plugins/Registry';

const m = vi.hoisted(() => ({ setup: { autoSwg: { enabled: true, shareCode: '' }, chlorinators: [], general: { location: {} }, poolMath: {} } as any, archived: [] as any[], chlorId: undefined as number | undefined }));
const setup = m.setup;
vi.mock('../../config/Config', () => ({ config: { getSection: () => ({}) } }));
vi.mock('../../logger/Logger', () => ({ logger: { error: () => { }, warn: () => { }, info: () => { }, verbose: () => { }, debug: () => { } } }));
vi.mock('../../controller/Equipment', () => ({ sys: m.setup }));
vi.mock('../../controller/State', () => ({ state: { autoSwg: {} } }));
vi.mock('../../controller/ChlorinatorLogService', () => ({ firstChlorinatorId: () => m.chlorId }));
vi.mock('../../controller/PoolMathArchive', () => ({ archivedFcReadings: () => m.archived, readPoolMathArchive: () => ({ entries: [] }) }));
vi.mock('../../controller/AutoSwgHistory', () => ({ readAutoSwgHistory: () => [], toLocalSwgEntries: () => [] }));
vi.mock('../../controller/AutoSwgProjection', () => ({ projectionLog: { read: () => [] } }));
vi.mock('../../controller/ChlorinatorLog', () => ({ chlorinatorLog: { read: () => [] } }));
vi.mock('../../controller/ChlorinatorPowerLog', () => ({ chlorinatorPowerLog: { read: () => [] } }));
vi.mock('../../controller/AutoSwgSaltHistory', () => ({ saltHistory: { daily: () => [] } }));
vi.mock('../../controller/ChlorinatorUsage', () => ({ cellUsageSince: () => 0, cycleConduction: () => 0, pctAtFromHours: () => 0, mergeSwgEntries: () => [] }));
vi.mock('../../controller/SwgAssistBand', () => ({ bandDecision: () => undefined }));

import { NJSPC_OWNER, registerNjsCapabilities, setPoolAssistSources } from '../../controller/plugins/PoolAssist';

// an empty data folder: the PoolMath readiness checks for data/poolMathArchive.json
const home = process.cwd();
afterEach(() => { process.chdir(home); });
beforeEach(() => { process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'njs-cap-'))); m.archived = []; m.chlorId = undefined; setup.autoSwg = { enabled: true, shareCode: '' }; setup.general.location = {}; });

describe("njsPC's own capabilities", () => {
    it('registers the sources, the built-in projection and SWG Assist', () => {
        const r = new CapabilityRegistry(0);
        registerNjsCapabilities(r);
        expect(r.list().map(s => s.id)).toEqual(['source.chlorinator.log', 'source.level.daily', 'source.location', 'source.poolmath.log', 'source.pump.hours', 'source.salt.daily', 'source.solarTemp.hours',
            'source.swg.history', 'source.waterTemp.hours', 'source.weather.hours', 'model.fc.swgAssist', 'controller.swg.assist']);
        expect(r.list().every(s => s.owner === NJSPC_OWNER)).toBe(true);
    });
    it('an empty setup says why each is not available', () => {
        const r = new CapabilityRegistry(0);
        registerNjsCapabilities(r);
        expect(r.status('source.poolmath.log')!.reason).toBe('no PoolMath share code and no archived tests');
        expect(r.status('source.chlorinator.log')!.reason).toBe('no chlorinator is set up');
        expect(r.status('source.location')!.reason).toBe('no location in General settings');
        expect(r.status('model.fc.swgAssist')!.reason).toMatch(/^needs source.poolmath.log/);
        expect(r.status('source.swg.history')!.available).toBe(true);
        expect(r.status('source.level.daily')!.reason).toBe('this build has no level sensor support');
    });
    it('a full setup makes them available, read at each query', () => {
        const r = new CapabilityRegistry(0);
        registerNjsCapabilities(r);
        setup.autoSwg.shareCode = 'abc'; m.chlorId = 1; setup.general.location = { latitude: 28.5, longitude: -81.4 };
        setPoolAssistSources({ weatherHours: () => [{ t: 1 }], waterTempHours: () => [], pumpHours: () => [], sensorHours: () => [],
            levelReady: () => true, levelDaily: () => [{ t: 2, level: -0.4 }], levelHours: () => [] });
        expect(r.list().filter(s => !s.available).map(s => s.id)).toEqual([]);
        expect(r.get('source.weather.hours', '1.0').hours(0, 1)).toEqual([{ t: 1 }]);
        expect(r.get('source.level.daily', '1.0').daily(0, 3)).toEqual([{ t: 2, level: -0.4 }]);
        setup.autoSwg.enabled = false;
        expect(r.status('controller.swg.assist')!.reason).toBe('SWG Assist is off');
    });
});

describe('the built-in projection as FC model runs', () => {
    it('each run is its lead, after, hourly and reading points in time order, without the before points; it starts at its lead', async () => {
        const { projectionRuns } = await import('../../controller/plugins/PoolAssist');
        const pts: any[] = [
            { t: 100, fc: 6, kind: 'lead', run: 150 }, { t: 150, fc: 5.8, kind: 'after', run: 150 }, { t: 200, fc: 5.5, kind: 'hourly', run: 150 },
            { t: 220, fc: 5.4, kind: 'reading', run: 150 }, { t: 300, fc: 5.0, kind: 'before', run: 150 },
            { t: 300, fc: 7, kind: 'after', run: 300 }, { t: 360, fc: 6.8, kind: 'hourly', run: 300 }
        ];
        const runs = projectionRuns(pts.slice().reverse());
        expect(runs).toEqual([
            { model: 'model.fc.swgAssist', run: 150, start: { t: 100, fc: 6 }, points: [{ t: 100, fc: 6 }, { t: 150, fc: 5.8 }, { t: 200, fc: 5.5 }, { t: 220, fc: 5.4 }] },
            { model: 'model.fc.swgAssist', run: 300, start: undefined, points: [{ t: 300, fc: 7 }, { t: 360, fc: 6.8 }] }
        ]);
        expect(projectionRuns(pts, 200, 400).map(r => r.run)).toEqual([300]);
    });
});
