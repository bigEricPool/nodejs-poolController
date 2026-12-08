// The conditions log's settings record (controller/SettingsAudit.ts) and the states rebuilt from the solar log (controller/ConditionBackfill.ts).
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { diffFlat, flatten, SettingsAudit } from '../../controller/SettingsAudit';
import { backfillFromSolarLogs, eventsFromLog, lineTime, statesOfLine } from '../../controller/ConditionBackfill';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'condset-'));
const T = Date.UTC(2026, 11, 8, 15);

describe('the settings record', () => {
    it('writes a baseline the first time, then only what changed, and never a secret', () => {
        const d = tmpDir(), written: any[] = [];
        const a = new SettingsAudit(() => path.join(d, 'conditionSettings.json'), evs => written.push(...evs));
        a.check({ weather: { stationId: 'X1', apiKey: 'abc', keepDays: 1100 }, pumps: [{ id: 50, relays: [{ id: 1, watts: 360 }] }], gone: undefined }, T);
        expect(written).toEqual([
            { t: new Date(T).toISOString(), ev: 'settings', section: 'pumps', baseline: true, values: { '0.id': 50, '0.relays.0.id': 1, '0.relays.0.watts': 360 } },
            { t: new Date(T).toISOString(), ev: 'settings', section: 'weather', baseline: true, values: { stationId: 'X1', keepDays: 1100 } }
        ]);
        expect(fs.readFileSync(path.join(d, 'conditionSettings.json'), 'utf8')).not.toContain('abc');
        written.length = 0;
        expect(a.check({ weather: { stationId: 'X1', apiKey: 'abc', keepDays: 1100 }, pumps: [{ id: 50, relays: [{ id: 1, watts: 360 }] }] }, T + 1)).toEqual([]);
        // a new instance (a restart) compares with what was kept: a change made while stopped is caught
        const b = new SettingsAudit(() => path.join(d, 'conditionSettings.json'), evs => written.push(...evs));
        b.check({ weather: { stationId: 'X2', apiKey: '' , keepDays: 1100 }, pumps: [{ id: 50, relays: [{ id: 1, watts: 400 }] }] }, T + 2);
        expect(written).toEqual([
            { t: new Date(T + 2).toISOString(), ev: 'settings', section: 'pumps', changes: [{ p: '0.relays.0.watts', from: 360, to: 400 }] },
            { t: new Date(T + 2).toISOString(), ev: 'settings', section: 'weather', changes: [{ p: 'stationId', from: 'X1', to: 'X2' }] }
        ]);
    });
    it('flattens nested settings to paths and diffs them', () => {
        expect(flatten({ a: { b: [1, { c: 2 }] }, e: [], f: null })).toEqual({ 'a.b.0': 1, 'a.b.1.c': 2, e: [], f: null });
        expect(diffFlat({ a: 1, b: 2, shareCode: 'x' }, { a: 1, c: 3, shareCode: 'y' })).toEqual([{ p: 'b', from: 2 }, { p: 'c', to: 3 }, { p: 'shareCode', redacted: true }]);
    });
});

describe('the states rebuilt from the solar log', () => {
    const ctx = () => ({ pumpIdByName: { 'Calimar 3hp VSP': 50 } as { [n: string]: number }, solarHeaterId: undefined as number });
    it('reads the time and each kind of line', () => {
        expect(lineTime('[03/10/2026, 10:40:54] info: x')).toBe(new Date(2026, 9, 3, 10, 40, 54).getTime());
        const c = ctx();
        expect(statesOfLine('[03/10/2026, 10:40:54] \x1b[32minfo\x1b[39m: Solar Heater 1 (heater 256): switching on', c)).toEqual({ heater256: true, solar: true, 'heater256.cool': false });
        expect(c.solarHeaterId).toBe(256);
        expect(statesOfLine('[03/10/2026, 19:51:52] info: Solar Solar Panels (heater 256): switching to cooling', c)).toEqual({ heater256: true, solar: true, 'heater256.cool': true });
        expect(statesOfLine('[03/10/2026, 20:02:51] info: Solar Heater 1 (heater 256): switching off', c)).toEqual({ heater256: false, solar: false, 'heater256.cool': false });
        // the body's heat status flaps (off -> cooling -> off in one second while the heater cools): not used
        expect(statesOfLine('[03/10/2026, 19:51:52] info: Kentshire Pool: heat status off -> cooling', c)).toBeUndefined();
        expect(statesOfLine('[08/12/2026, 09:07:00] info: NCP: Setting Pump Calimar 3hp VSP relays to Relay 1: on, Relay 2: off, Relay 3: off, and Relay 4: off. Solar heaters: Solar Panels off.', c))
            .toEqual({ 'pump50.r1': true, 'pump50.r2': false, 'pump50.r3': false, 'pump50.r4': false });
        expect(statesOfLine('[03/10/2026, 10:57:24] info: NCP: Setting Pump Other relays to Relay 1: off', c)).toBeUndefined();
        expect(statesOfLine('[03/10/2026, 10:57:29] info: Solar-related circuit Pool (#6) turned on: circuit of Kentshire Pool, and a solar heater is installed', c)).toEqual({ circuit6: true });
        expect(statesOfLine('[03/10/2026, 10:57:29] info: Solar-related virtual circuit Solar (#252) turned off', c)).toBeUndefined();
        expect(statesOfLine('[03/10/2026, 10:40:14] info: Solar Heater 1 heating (Kentshire Pool, mode solar): water 83.7', c)).toBeUndefined();
    });
    it('writes only changes, before the conditions log began, and rebuilds the file whole', async () => {
        const d = tmpDir(), logs = path.join(d, 'logs');
        fs.mkdirSync(logs);
        fs.writeFileSync(path.join(logs, 'solarLog(2026-10-03_10-40-08).log'), [
            '[03/10/2026, 10:40:54] info: Solar Heater 1 (heater 256): switching on',
            '[03/10/2026, 10:41:00] info: NCP: Setting Pump Calimar 3hp VSP relays to Relay 1: on, Relay 2: on.',
            '[03/10/2026, 10:41:02] info: NCP: Setting Pump Calimar 3hp VSP relays to Relay 1: on, Relay 2: on.'
        ].join('\n'));
        fs.writeFileSync(path.join(logs, 'solarLog(2026-10-04_08-00-00).log'), [
            '[04/10/2026, 08:00:00] info: Solar Heater 1 (heater 256): switching off',
            '[06/12/2026, 08:00:00] info: Solar Heater 1 (heater 256): switching on'
        ].join('\n'));
        fs.writeFileSync(path.join(logs, 'njsPC.log'), '[04/10/2026, 08:00:00] info: Solar Heater 1 (heater 256): switching on');
        const out = path.join(d, 'conditionEvents.backfill.jsonl');
        const r = await backfillFromSolarLogs(logs, out, ctx(), new Date(2026, 11, 1).getTime());
        expect(r.files).toBe(2);
        const evs = fs.readFileSync(out, 'utf8').trim().split('\n').map(x => JSON.parse(x));
        expect(evs.map(e => [e.k, e.on])).toEqual([['heater256', true], ['solar', true], ['heater256.cool', false], ['pump50.r1', true], ['pump50.r2', true], ['heater256', false], ['solar', false]]);
        expect(evs.every(e => e.src === 'solarLog')).toBe(true);
        await backfillFromSolarLogs(logs, out, ctx(), new Date(2026, 11, 1).getTime());
        expect(fs.readFileSync(out, 'utf8').trim().split('\n').length).toBe(7);
    });
    it('a cooling run is on from switching to cooling until switching off', () => {
        const text = ['[03/10/2026, 19:51:52] info: Solar Heater 1 (heater 256): switching to cooling', '[03/10/2026, 19:51:52] info: Kentshire Pool: heat status cooling -> off',
            '[03/10/2026, 20:02:51] info: Solar Heater 1 (heater 256): switching off'].join('\n');
        expect(eventsFromLog(text, ctx(), {}).map(e => [e.k, e.on])).toEqual([['heater256', true], ['solar', true], ['heater256.cool', true], ['heater256', false], ['solar', false], ['heater256.cool', false]]);
    });
});
