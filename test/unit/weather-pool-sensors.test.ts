// The pool's own UV and level sensors in the weather log: added to each station hour when hours are read (by the hour the station hour
// covers), summed into the day's UV dose, and shown in the summary with their fault flags.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => { }, warn: () => { }, info: () => { }, verbose: () => { }, debug: () => { }, silly: () => { } } }));

import { summarizeDays, WeatherHistory, WeatherHour } from '../../controller/WeatherHistory';

const H = 3600000;
const T0 = Date.UTC(2026, 11, 6, 15, 0, 0);    // a whole hour
const hour = (t: number, lt: string, extra: Partial<WeatherHour> = {}): WeatherHour => Object.assign({ t: t, lt: lt }, extra);

describe('Pool sensors in the weather log', () => {
    const wh = new WeatherHistory(async () => ({ status: 200, data: {} }));
    const add = (hs: WeatherHour[]) => (wh as any).addPoolSensors(hs, T0 - 2 * H, T0 + 2 * H) as WeatherHour[];
    it('leaves the hours alone with no sensors', () => {
        const hs = [hour(T0, '2026-12-06T10:00:00')];
        expect(add(hs)).toBe(hs);
    });
    it('adds the sensor hour the station hour covers, on copies', () => {
        wh.setPoolSensors({
            uvHours: () => [{ t: T0 - H, n: 120, mean: 42.5, max: 80, whm2: 42.5 }],
            levelHours: () => [{ t: T0 - H, level: -0.42, refLevel: -0.35, units: 'in' }, { t: T0, level: -0.43, units: 'in' }],
            current: () => ({ uv: { value: 40, fault: false }, level: { value: -0.43, fault: true, faultText: 'no reply' } })
        });
        // Stamped at the end of its hour (14:59:58 or 15:00:00 UTC both close the 14:00 hour).
        const a = hour(T0 - 2000, '2026-12-06T09:59:58'), b = hour(T0, '2026-12-06T10:00:00'), c = hour(T0 + H, '2026-12-06T11:00:00'), d = hour(T0 + 2 * H, '2026-12-06T12:00:00');
        const out = add([a, b, c, d]);
        expect(out[0]).toMatchObject({ poolUv: 42.5, poolUvMax: 80, poolUvDose: 42.5, poolUvN: 120, poolLevel: -0.42, poolLevelRef: -0.35, poolLevelUnits: 'in' });
        expect(out[1]).toMatchObject({ poolUv: 42.5, poolLevel: -0.42 });
        expect(out[2]).toMatchObject({ poolLevel: -0.43, poolLevelUnits: 'in' });
        expect(out[2].poolUv).toBeUndefined();
        expect(out[2].poolLevelRef).toBeUndefined();
        expect(out[3]).toBe(d);
        expect((a as any).poolUv).toBeUndefined();     // the stored hour is not changed
    });
    it('keeps the station hours when the sensors cannot be read', () => {
        wh.setPoolSensors({ uvHours: () => { throw new Error('x'); }, levelHours: () => [], current: () => ({}) });
        const hs = [hour(T0, '2026-12-06T10:00:00')];
        expect(add(hs)).toBe(hs);
    });
    it('sums the day\'s UV dose and keeps its highest hour', () => {
        const days = summarizeDays([
            hour(T0, '2026-12-06T10:00:00', { poolUvDose: 40, poolUvMax: 70 }),
            hour(T0 + H, '2026-12-06T11:00:00', { poolUvDose: 55.25, poolUvMax: 90 }),
            hour(T0 + 2 * H, '2026-12-06T12:00:00', { temp: 70 })
        ]);
        expect(days[0]).toMatchObject({ poolUvDose: 95.3, poolUvHigh: 90, poolUvHours: 2 });
        expect(summarizeDays([hour(T0, '2026-12-06T10:00:00', { temp: 70 })])[0].poolUvDose).toBeUndefined();
    });
    it('puts the latest readings and fault flags in the summary, even without a station', async () => {
        const w2 = new WeatherHistory(async () => ({ status: 200, data: {} }));
        w2.setPoolSensors({ uvHours: () => [], levelHours: () => [], current: () => ({ uv: { value: 40, fault: false }, level: { value: -0.43, fault: true } }) });
        const s = await w2.summary({ enabled: false });
        expect(s.pool).toEqual({ uv: { value: 40, fault: false }, level: { value: -0.43, fault: true } });
        const w3 = new WeatherHistory(async () => ({ status: 200, data: {} }));
        expect((await w3.summary({ enabled: false })).pool).toBeUndefined();
    });
});
