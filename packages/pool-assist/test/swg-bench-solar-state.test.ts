// SWG Assist Model Bench, 2026-12-08: the solar sensor reads the roof air by the collectors only while solar is off; while solar runs it reads the
// water. mergeSolarSensor takes the readings while solar was off where the conditions log has them, keeps an hour's mean when solar ran at most
// SOLAR_RUN_MAX_SEC (or whether it ran is not known), and leaves an hour solar ran longer without a solar reading. dailyCoverage counts, day by
// day, what each input had: read, filled or missing.
import { describe, expect, it } from 'vitest';
import { BenchHour, dailyCoverage, fillSensorGaps, HOUR_MS, mergeSolarSensor, SOLAR_RUN_MAX_SEC } from '../src/AutoSwgBenchModel';

const T0 = Date.UTC(2026, 11, 1, 15);
const row = (t: number): BenchHour => ({ t: t, gen: 0, genFrom: 'log', frac: 1, clear: 0 });

describe('the solar sensor and the solar state', () => {
    it('uses the readings while solar was off, drops an hour that read the water, keeps one where the state is not known', () => {
        const idle = row(T0); mergeSolarSensor(idle, { solar: 82, solarHi: 95, solarIdle: 90, solarRunSec: 3000, air: 70 });
        expect([idle.solarT, idle.solarTHi, idle.solarRunSec, idle.airLocal]).toEqual([90, undefined, 3000, 70]);
        const water = row(T0); mergeSolarSensor(water, { solar: 82, solarHi: 84, solarRunSec: SOLAR_RUN_MAX_SEC + 1, air: 70 });
        expect([water.solarT, water.solarTHi, water.airLocal]).toEqual([undefined, undefined, 70]);
        const brief = row(T0); mergeSolarSensor(brief, { solar: 92, solarHi: 95, solarRunSec: SOLAR_RUN_MAX_SEC });
        expect([brief.solarT, brief.solarTHi]).toEqual([92, 95]);
        const unknown = row(T0); mergeSolarSensor(unknown, { solar: 92, solarHi: 95 });
        expect([unknown.solarT, unknown.solarTHi, unknown.solarRunSec]).toEqual([92, 95, undefined]);
    });
    it('counts each day read, filled and missing', () => {
        const rows: BenchHour[] = [];
        for (let i = 1; i <= 4; i++) {
            const r = row(T0 + i * HOUR_MS);
            r.sun = 500; r.clear = 800; r.air = 68;
            if (i === 1) mergeSolarSensor(r, { solar: 90, air: 70, solarRunSec: 0 });
            if (i === 2) mergeSolarSensor(r, { solar: 80, solarRunSec: 3600 });
            rows.push(r);
        }
        fillSensorGaps(rows);
        const [d] = dailyCoverage(rows, 0, Infinity, () => '2026-12-01');
        expect(d).toEqual({ date: '2026-12-01', hours: 4, sun: 4, genLog: 4, genAny: 4, temp: 0, pump: 0, solarReal: 1, solarFill: 3, solarMissing: 0, solarRan: 1, solarState: 2, airReal: 1, airFill: 3, airMissing: 0 });
    });
});
