// SWG Assist Model Bench, 2026-12-08: the array sensor (a black sensor beside the collectors, standing in for the array's temperature) and the air
// sensor are right in every state, so mergeSolarSensor takes them as they are, solar running or not, and keeps the seconds solar ran for the
// coverage report. dailyCoverage counts, day by day, what each input had: read, filled or missing.
import { describe, expect, it } from 'vitest';
import { BenchHour, dailyCoverage, fillSensorGaps, HOUR_MS, mergeSolarSensor } from '../src/AutoSwgBenchModel';

const T0 = Date.UTC(2026, 11, 1, 15);
const row = (t: number): BenchHour => ({ t: t, gen: 0, genFrom: 'log', frac: 1, clear: 0 });

describe('the array sensor and the solar state', () => {
    it('takes the array and air sensors whether solar ran or not', () => {
        const ran = row(T0); mergeSolarSensor(ran, { solar: 82, solarHi: 95, solarRunSec: 3600, air: 70 });
        expect([ran.solarT, ran.solarTHi, ran.solarRunSec, ran.airLocal]).toEqual([82, 95, 3600, 70]);
        const unknown = row(T0); mergeSolarSensor(unknown, { solar: 92, solarHi: 95 });
        expect([unknown.solarT, unknown.solarTHi, unknown.solarRunSec, unknown.airLocal]).toEqual([92, 95, undefined, undefined]);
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
        expect(d).toEqual({ date: '2026-12-01', hours: 4, sun: 4, genLog: 4, genAny: 4, temp: 0, pump: 0, solarReal: 2, solarFill: 2, solarMissing: 0, solarRan: 1, solarState: 2, airReal: 1, airFill: 3, airMissing: 0 });
    });
});
