// SWG Assist Model Bench, 2026-12-08: the pool's air sensor was kept only from 12-06, and the solar sensor before that only while solar was judged.
// fillSensorGaps fills an hour with no pool air from the station's air (moved by the median difference) and a daylight hour with no solar sensor from
// the station's sun (by their least-squares ratio). A span with the solar sensor is used only when SOLAR_MIN_REAL of its clear-sky sun is real, and a
// fit weights each interval by that share.
import { describe, expect, it } from 'vitest';
import { BenchHour, BenchVariant, DAY_MS, fillSensorGaps, fitVariant, HOUR_MS, Interval, SOLAR_F_PER_WM2, SOLAR_MIN_REAL, solarExcess, sunFeature } from '../src/AutoSwgBenchModel';

const T0 = Date.UTC(2026, 10, 1);
const day = (d: number) => T0 + d * DAY_MS;
// hourly rows: daylight 10:00-16:00 UTC with station sun 300-700 W/m2, station air 70 F, pool air 2 F warmer, solar sensor 0.01 F per W/m2 over the pool air
function rows(days: number, edit?: (r: BenchHour, h: number) => void): BenchHour[] {
    const out: BenchHour[] = [];
    for (let t = T0 + HOUR_MS; t <= day(days); t += HOUR_MS) {
        const h = new Date(t - HOUR_MS).getUTCHours(), lit = h >= 10 && h < 16;
        const sun = lit ? 300 + 100 * ((Math.floor((t - HOUR_MS - T0) / DAY_MS) * 7 + h) % 5) : 0;
        const r: BenchHour = { t: t, gen: 0, genFrom: 'log', frac: 1, clear: lit ? 800 : 0, sun: sun, air: 70, airLocal: 72, solarT: 72 + 0.01 * sun };
        if (edit) edit(r, h);
        out.push(r);
    }
    return out;
}
const solarV: BenchVariant = { id: 'solar-45', version: 1, kind: 'model', sun: 'solarTemp', fcTerm: 'none', fitDays: 45, ridge: 0, fcPath: 'model', cya: 'path', minIntervals: 5 };
const cya = [{ t: day(0), ppm: 80 }];

describe('filling the sensor gaps', () => {
    it('an hour without pool air takes the station air moved by the median difference; with too few hours to compare, unmoved', () => {
        const r = rows(4, (x, h) => { if (x.t < day(2)) delete x.airLocal; });
        fillSensorGaps(r);
        const gap = r.find(x => x.t < day(2))!, kept = r.find(x => x.t > day(3))!;
        expect(gap.airFill).toBe(72);
        expect(kept.airFill).toBeUndefined();
        const few = rows(1, x => { if (x.t > T0 + 2 * HOUR_MS) delete x.airLocal; });
        fillSensorGaps(few);
        expect(few[5].airFill).toBe(70);
    });
    it('a daylight hour without the solar sensor is estimated from the station sun by the ratio of the hours with both; a dark hour is not', () => {
        const r = rows(10, (x, h) => { if (x.t > day(9) && x.t <= day(10)) delete x.solarT; });
        fillSensorGaps(r);
        const lit = r.find(x => x.t > day(9) && x.clear > 20)!, dark = r.find(x => x.t > day(9) && !(x.clear > 20))!;
        expect(lit.solarFill!).toBeCloseTo(0.01 * lit.sun!, 3);
        expect(dark.solarFill).toBeUndefined();
        expect(solarExcess(lit)).toBeUndefined();
        // too few daylight hours with both: the forecast's fixed relation
        const short = rows(2, x => { if (x.t > day(1)) delete x.solarT; });
        fillSensorGaps(short);
        const s = short.find(x => x.t > day(1) && x.clear > 20)!;
        expect(s.solarFill!).toBeCloseTo(SOLAR_F_PER_WM2 * s.sun!, 3);
    });
});

describe('a span with filled solar hours', () => {
    const fc = () => 8;
    it('is used from SOLAR_MIN_REAL of its sun real, with that share; below it, not; other terms are not affected', () => {
        // one of the six daylight hours of the last day missing: 1/18 of a 3-day span
        const one = rows(10, (x, h) => { if (x.t > day(9) && h === 12) delete x.solarT; });
        fillSensorGaps(one);
        const real = { share: 0 };
        expect(typeof sunFeature(solarV, one, day(7), day(10), () => 80, fc, undefined, undefined, undefined, real)).toBe('number');
        expect(real.share).toBeCloseTo(17 / 18, 2);
        expect(real.share).toBeGreaterThanOrEqual(SOLAR_MIN_REAL);
        // a whole day missing: 1/3 of the span
        const day9 = rows(10, x => { if (x.t > day(9)) delete x.solarT; });
        fillSensorGaps(day9);
        expect(sunFeature(solarV, day9, day(7), day(10), () => 80, fc)).toBeUndefined();
        const pool = Object.assign({}, solarV, { sun: 'pool' as const });
        const r2 = { share: 0 };
        expect(typeof sunFeature(pool, day9, day(7), day(10), () => 80, fc, undefined, undefined, undefined, r2)).toBe('number');
        expect(r2.share).toBe(1);
    });
    it('the fit uses intervals with an hour filled, weighted by their real share; a half-filled one is left out', () => {
        // 2-day intervals; FC loss = 0.5 x the sun term / 1000 + 0.4 per day
        const r = rows(30, (x, h) => {
            const d = Math.floor((x.t - HOUR_MS - T0) / DAY_MS);
            if (d % 4 === 1 && h === 13) delete x.solarT;          // one hour in every other interval
            if (d >= 26) delete x.solarT;                           // the last two intervals: no sensor at all
        });
        const full = rows(30);
        const ivs: Interval[] = [];
        for (let d = 0; d + 2 <= 30; d += 2) {
            let s = 0;
            for (const x of full) if (x.t > day(d) && x.t <= day(d + 2)) s += (solarExcess(x) || 0) * 100 / 1000;
            ivs.push({ t1: day(d), f1: 8, t2: day(d + 2), f2: 8, gen: 0.5 * s + 0.8 });
        }
        fillSensorGaps(r);
        const fit = fitVariant(solarV, ivs, r, cya, day(30))!;
        expect(fit.fallback).toBeUndefined();
        expect(fit.n).toBe(13);
        expect(fit.a).toBeCloseTo(0.5, 1);
        expect(fit.b).toBeCloseTo(0.4, 1);
    });
});
