// The hourly solar and air sensor record (controller/SensorHistory.ts): an hour is written when the next one starts, with the means and the solar
// sensor's high; an unplugged sensor's reading is left out; hours() gives the completed hours asked for, also after a restart.
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { SensorHistory, sensorHourOf } from '../../controller/SensorHistory';

const H = 3600000;
const T = Date.UTC(2026, 10, 22, 14);
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-')), 'sensorHistoryHourly.jsonl');

describe('the solar and air sensor record', () => {
    it('writes each hour when the next starts, leaving out unplugged readings', () => {
        const f = tmpFile();
        const s = new SensorHistory(() => f);
        s.record(90, 80, T + 60000);
        s.record(94, 81, T + 120000);
        s.record(-1931, 82, T + 180000);
        expect(s.hours(0, Infinity)).toEqual([]);
        s.record(88, 79, T + H + 60000);
        expect(s.hours(0, Infinity)).toEqual([{ t: T, n: 3, solar: 92, solarHi: 94, air: 81 }]);
        s.record(87, undefined, T + 3 * H);            // the hour between had no readings: no line for it
        expect(s.hours(0, Infinity).map(r => r.t)).toEqual([T, T + H]);
        expect(fs.readFileSync(f, 'utf8').trim().split('\n').length).toBe(2);
        // after a restart the file is read back
        const again = new SensorHistory(() => f);
        expect(again.hours(T + H, T + 2 * H)).toEqual([{ t: T + H, n: 1, solar: 88, solarHi: 88, air: 79 }]);
    });
    it('an hour with only one of the two sensors keeps that one', () => {
        expect(sensorHourOf(T, [], [70, 72])).toEqual({ t: T, n: 2, air: 71 });
        expect(sensorHourOf(T, [100], [])).toEqual({ t: T, n: 1, solar: 100, solarHi: 100 });
    });
});
