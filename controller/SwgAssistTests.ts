/*  nodejs-poolController.  An application to control pool equipment.
Copyright (C) 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026.
Russell Goldin, tagyoureit.  russ.goldin@gmail.com

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

// SWG Assist's test cleaning: the one interpretation of the FC and CYA tests that stays in core (restructure plan, R2). SWG Assist's calculation
// (AutoSwgService.computeRecommendation, its cleanTests step), and later the bench through the plugin host, read the tests through these functions, so
// the models, the belief and the trust scores all see one cleaned set:
// - the as-known-at cut: a calculation as of a past moment sees only the tests (and additions) logged by then;
// - the liquid chlorine credit: chlorine logged as added between two tests counts as FC the SWG did not make;
// - the anomaly flag: an interval over which FC rose more than the SWG and the logged chlorine explain (by more than the tolerance) is left out of
//   the burn average; an interval with a super chlorinate run in it is never flagged (the rise is the run's);
// - the resolution: a test kit reads FC to 0.5 ppm, so each test says whether it sits on that step. Nothing is rounded here.
// Pure functions only: no files, no clock, no settings. Generation is passed in (it needs the SWG log, the power log and the cycle count).

export const ANOMALY_TOLERANCE_PPM = 2;    // default for fcAnomalyTolerancePpm
export const FC_TEST_RESOLUTION_PPM = 0.5;

export interface TestReading { ts: Date; value: number; }
export interface LiquidChlorineAddition { ts: Date; percent: number; ml: number; }

// What a calculation as of `ms` knows: the entries logged by then (all of them when ms is undefined).
export function knownBy<T extends { ts: Date }>(list: T[], ms: number | undefined): T[] {
    return typeof ms === 'undefined' ? list : list.filter(e => e.ts.getTime() <= ms);
}

// ppm of FC a liquid chlorine addition adds to a pool of `gallons`: strength x volume / pool volume (1 gal of 10% in 10,000 gal is 10 ppm).
export function chlorineAdditionPpm(a: { percent: number; ml: number }, gallons: number): number {
    return gallons > 0 ? (a.percent / 100) * 1_000_000 * a.ml / (gallons * 3785.411784) : 0;
}

// Whether the liquid chlorine credit applies: the setting is on (default), the pool volume is known and something was logged.
export function creditsChlorine(setting: boolean | undefined, gallons: number, additions: LiquidChlorineAddition[]): boolean {
    return setting !== false && gallons > 0 && additions.length > 0;
}

// Liquid chlorine credited over (a, b], in ppm; 0 when the credit does not apply.
export function chlorineCreditBetween(additions: LiquidChlorineAddition[], gallons: number, credit: boolean, a: Date, b: Date): number {
    return credit
        ? additions.filter(x => x.ts.getTime() > a.getTime() && x.ts.getTime() <= b.getTime()).reduce((sum, x) => sum + chlorineAdditionPpm(x, gallons), 0)
        : 0;
}

// The anomaly tolerance in force: the setting when it is a number of 0 or more, else the default.
export function anomalyToleranceOf(setting: number | undefined): number {
    return typeof setting === 'number' && setting >= 0 ? setting : ANOMALY_TOLERANCE_PPM;
}

// Whether a test value sits on the test kit's 0.5 ppm step.
export function onTestStep(value: number): boolean {
    return isFinite(value) && Math.abs(value / FC_TEST_RESOLUTION_PPM - Math.round(value / FC_TEST_RESOLUTION_PPM)) < 1e-9;
}

// One interval between consecutive FC tests: what the SWG made (gen), what was added (added: liquid chlorine and the super chlorinate credit), the
// rise between the tests, the consumption that leaves (consumed = gen + added - rise), per day equivalent (perDay), and its flags: suspect (FC rose
// more than everything made explains, by more than the tolerance) and uncovered (it starts before the first SWG entry, so what the SWG did is unknown).
export interface TestInterval {
    t1: Date; t2: Date; perDay: number; consumed: number; rise: number; gen: number; added: number; days: number; suspect: boolean; uncovered: boolean;
}
export interface IntervalInputs {
    generated: (a: Date, b: Date) => number;          // what the SWG made over [a, b]
    added: (a: Date, b: Date) => number;              // chlorine added over (a, b] beyond the SWG entries (liquid chlorine, super chlorinate)
    dayEquivalents: (a: Date, b: Date) => number;     // consumption days over [a, b] (the night may count for less)
    superChlorIn: (a: Date, b: Date) => boolean;      // a super chlorinate run falls in [a, b]
    tolerance: number;                                // anomalyToleranceOf(setting)
    firstSwgMs: number;                               // the first SWG entry
}
export function testIntervals(fcEvents: TestReading[], o: IntervalInputs): TestInterval[] {
    const intervals: TestInterval[] = [];
    for (let i = 0; i < fcEvents.length - 1; i++) {
        const [t1, fc1] = [fcEvents[i].ts, fcEvents[i].value];
        const [t2, fc2] = [fcEvents[i + 1].ts, fcEvents[i + 1].value];
        if (t2.getTime() <= t1.getTime()) continue;
        const gen = o.generated(t1, t2);
        const rawDelta = fc2 - fc1;
        const added = o.added(t1, t2);
        const consumed = gen + added - rawDelta;
        const days = o.dayEquivalents(t1, t2);
        // an interval with a super chlorinate run in it is not flagged: the rise is the run's
        const suspect = o.tolerance > 0 && consumed < -o.tolerance && !o.superChlorIn(t1, t2);
        intervals.push({ t1, t2, perDay: days > 0 ? consumed / days : 0, consumed, rise: rawDelta, gen, added, days, suspect, uncovered: t1.getTime() < o.firstSwgMs });
    }
    return intervals;
}

// The cleaned test set, as the bench will read it (host.shared.cleanTests): each FC and CYA test known by then, with its flags. An FC test is
// `anomaly` when the interval that ends at it was flagged suspect, `credited` with the liquid chlorine added since the test before it, and `onStep`
// when it sits on the kit's 0.5 ppm step.
export interface CleanTest {
    t: number; kind: 'fc' | 'cya'; value: number;
    anomaly?: boolean; uncovered?: boolean; creditedPpm?: number; onStep: boolean;
}
export function cleanTestSet(fc: TestReading[], cya: TestReading[], intervals: TestInterval[], chlorineBetween: (a: Date, b: Date) => number): CleanTest[] {
    const byEnd = new Map<number, TestInterval>();
    for (const iv of intervals) byEnd.set(iv.t2.getTime(), iv);
    const out: CleanTest[] = [];
    fc.forEach((e, i) => {
        const iv = byEnd.get(e.ts.getTime());
        const credited = i > 0 ? chlorineBetween(fc[i - 1].ts, e.ts) : 0;
        out.push({
            t: e.ts.getTime(), kind: 'fc', value: e.value, onStep: onTestStep(e.value),
            anomaly: iv && iv.suspect ? true : undefined, uncovered: iv && iv.uncovered ? true : undefined,
            creditedPpm: credited > 0 ? Math.round(credited * 100) / 100 : undefined
        });
    });
    for (const e of cya) out.push({ t: e.ts.getTime(), kind: 'cya', value: e.value, onStep: true });
    return out.sort((a, b) => a.t - b.t || (a.kind < b.kind ? 1 : -1));
}
