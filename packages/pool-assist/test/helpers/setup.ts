// The tests run the plugin's pure code with a stand-in host: njsPC's REAL shared functions (the cycle count and the range control, as the plugin
// gets them in njsPC), no data, and a scratch data folder. A test that needs data or settings sets them with testHost().
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cellUsageSince, cycleConduction, mergeSwgEntries, pctAtFromHours } from '../../../../controller/ChlorinatorUsage';
import { bandDecision } from '../../../../controller/SwgAssistBand';
import type { HostApi } from '../../../../controller/plugins/HostApi';
import { setHost } from '../../src/host';

export function makeTestHost(over: Partial<HostApi> = {}): HostApi {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-assist-test-'));
    const advice: any = {};
    const quiet = () => { };
    const api: HostApi = {
        apiVersion: '1.0', host: { version: 'test' }, dataDir: dir,
        logger: { error: quiet, warn: quiet, info: quiet, verbose: quiet, debug: quiet },
        now: () => Date.now(),
        config: {
            autoSwg: () => ({ gallons: 0, swgLbsPerDay: 0, shareCode: false }),
            chlorinator: () => undefined, firstChlorinatorId: () => undefined, location: () => ({}), poolMathGallons: () => 0
        },
        data: {
            poolMathEntries: () => [], fcReadings: () => [], cyaReadings: () => [], stabilizerAdditions: () => [], saltAdditions: () => [],
            saltAdditionPpm: () => 0, chlorineAdditions: () => [], swgEvents: () => [], swgHistory: () => [], toLocalSwgEntries: () => [],
            projectionPoints: () => [], chlorinatorOutputHours: () => [], chlorinatorPowerEvents: () => [], saltDaily: () => []
        },
        shared: { cellUsageSince, cycleConduction, pctAtFromHours, mergeSwgEntries, bandDecision, swgAssistProjector: () => undefined },
        publish: { advice: (k, v) => { advice[k] = v; }, currentAdvice: k => advice[k] },
        history: { register: () => { } },
        routes: { router: () => ({ get: quiet, put: quiet, post: quiet, delete: quiet } as any), mount: () => { } },
        events: { on: () => { } },
        timers: { setTimeout: (fn, ms) => setTimeout(fn, ms) as any, clear: h => clearTimeout(h as any), sleep: ms => new Promise(r => setTimeout(r, ms)) },
        net: { httpsGetJson: () => Promise.reject(new Error('no network in tests')) },
        backup: { declareFiles: () => { } }
    };
    return Object.assign(api, over);
}

export function testHost(over: Partial<HostApi> = {}): HostApi { const h = makeTestHost(over); setHost(h); return h; }

setHost(makeTestHost());
