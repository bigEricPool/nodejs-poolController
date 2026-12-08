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

// SWG Assist Model Bench, the comparisons between models. Pure functions only (AutoSwgBench.ts feeds them the score rows), so they can be unit tested.
//
// The scoreboard's own blocks give each model its figures on whatever tests it was scored on, and compare it with the live projection only. Here:
//   sameTests   every current model on only the tests all of them were scored on, each against the main model on those same tests. A model with
//               under minShare of the main model's tests (of the most-scored model's when there is no main) is left out, saying so, so a newer model
//               does not shrink the table to its few tests.
//   oneChange   every pair of models that differ in exactly one setting, on the tests both were scored on: what that one setting is worth.
// Each comparison is the paired difference in absolute miss (negative: the change misses less), its standard error and the bootstrap share of
// resamples in which it came out better, with a verdict (verdictOf): too few tests under VERDICT_MIN_N; the same when even the far end of the difference
// (its size plus two standard errors) is under MIN_DIFF_PPM, a tenth of a test kit's 0.5 ppm step; else better or worse when that share is at
// least VERDICT_P either way; else unclear.
// The rows given must already be the ones that count (flagged pairs out); a model's rows are keyed by the test time.
import { BenchVariant, pairedDifference } from './AutoSwgBenchModel';

export const VERDICT_P = 0.9;
export const VERDICT_MIN_N = 8;
export const SAME_TESTS_MIN_SHARE = 0.5;
export const MIN_DIFF_PPM = 0.05;

export interface CompareSeries { def: BenchVariant; rows: { t: number; miss: number; days: number }[]; }
export type Verdict = 'better' | 'worse' | 'same' | 'unclear' | 'few';
export interface Paired { n: number; meanDiff?: number; se?: number; pBetter?: number; verdict: Verdict; }
export interface SameTestsRow { id: string; version: number; label?: string; kind: string; n: number; mae?: number; bias?: number; maePerDay?: number; vsMain?: Paired; }
export interface SameTestsTable {
    main?: string; n: number; from?: number; to?: number;
    rows: SameTestsRow[];
    left: { id: string; version: number; label?: string; n: number; why: string }[];
    note?: string;
}
export interface Change { field: string; from: any; to: any; text: string; }
export interface OneChangeRow {
    group: string; groupLabel: string; change: Change;
    base: { id: string; version: number; label?: string; mae?: number };
    other: { id: string; version: number; label?: string; mae?: number };
    paired: Paired;
}

export function verdictOf(p: { n: number; meanDiff?: number; se?: number; pBetter?: number }): Verdict {
    if (p.n < VERDICT_MIN_N || typeof p.pBetter !== 'number' || typeof p.meanDiff !== 'number') return 'few';
    if (Math.abs(p.meanDiff) + 2 * (p.se || 0) < MIN_DIFF_PPM) return 'same';
    return p.pBetter >= VERDICT_P ? 'better' : p.pBetter <= 1 - VERDICT_P + 1e-9 ? 'worse' : 'unclear';
}
function paired(mine: number[], ref: number[]): Paired {
    const p = pairedDifference(mine, ref);
    return Object.assign({}, p, { verdict: verdictOf(p) });
}
const mean = (xs: number[]) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : undefined;
function byT(s: CompareSeries): Map<number, { miss: number; days: number }> {
    const m = new Map<number, { miss: number; days: number }>();
    for (const r of s.rows) if (typeof r.miss === 'number' && isFinite(r.miss)) m.set(r.t, r);
    return m;
}

// Every model on the same tests, each against the main one.
export function sameTests(series: CompareSeries[], mainId: string | undefined, minShare: number = SAME_TESTS_MIN_SHARE): SameTestsTable {
    const maps = series.map(s => ({ s: s, m: byT(s) }));
    const most = maps.reduce((x, e) => Math.max(x, e.m.size), 0);
    const out: SameTestsTable = { main: mainId, n: 0, rows: [], left: [] };
    if (!most) { out.note = 'no scores yet'; return out; }
    const mainN = (maps.find(e => e.s.def.id === mainId) || { m: new Map() }).m.size;
    const ref = mainN || most;
    const refWho = mainN ? 'the main model' : 'the most-scored model';
    const inc = maps.filter(e => {
        if (e.m.size >= minShare * ref && e.m.size > 0) return true;
        out.left.push({ id: e.s.def.id, version: e.s.def.version, label: e.s.def.label, n: e.m.size,
            why: e.m.size ? `${e.m.size} test${e.m.size === 1 ? '' : 's'}, under ${Math.round(minShare * 100)}% of the ${ref} ${refWho} has` : 'no tests scored yet' });
        return false;
    });
    let common: number[] = Array.from(inc[0].m.keys());
    for (const e of inc.slice(1)) common = common.filter(t => e.m.has(t));
    common.sort((a, b) => a - b);
    out.n = common.length;
    if (common.length) { out.from = common[0]; out.to = common[common.length - 1]; }
    const main = inc.find(e => e.s.def.id === mainId);
    if (!main) out.note = mainId ? `the main model (${mainId}) is not in the table, so nothing is compared with it` : 'no main model';
    const mainMiss = main ? common.map(t => main.m.get(t).miss) : undefined;
    for (const e of inc) {
        const miss = common.map(t => e.m.get(t).miss), days = common.map(t => e.m.get(t).days);
        const row: SameTestsRow = { id: e.s.def.id, version: e.s.def.version, label: e.s.def.label, kind: e.s.def.kind, n: common.length,
            mae: mean(miss.map(Math.abs)), bias: mean(miss), maePerDay: mean(miss.map((x, k) => Math.abs(x) / Math.max(days[k], 0.1))) };
        if (mainMiss && e !== main) row.vsMain = paired(miss, mainMiss);
        out.rows.push(row);
    }
    // the main model first, then by mean absolute miss
    out.rows.sort((a, b) => (a.id === mainId ? -1 : b.id === mainId ? 1 : (a.mae ?? Infinity) - (b.mae ?? Infinity)));
    return out;
}

// ------------------------------------------------------------ one setting at a time

// A model's settings with the defaults filled in (BenchVariant's comments), so an unset field and its default compare equal. Only the settings
// that apply to its kind.
function settingsOf(v: BenchVariant): { [k: string]: any } {
    const s: { [k: string]: any } = { kind: v.kind, dilution: v.dilution === true };
    if (v.kind === 'plain' || v.kind === 'model' || v.kind === 'copy') s.steadyFc = v.steadyFc === true;
    if (v.kind === 'plain') s.windowDays = v.windowDays ?? 14;
    if (v.kind === 'model') Object.assign(s, {
        sun: v.sun ?? 'pool', fcTerm: v.fcTerm ?? 'fcCya', fitDays: v.fitDays ?? 30, ridge: v.ridge ?? 0.5, fcPath: v.fcPath ?? 'model', cya: v.cya ?? 'held',
        temp: v.temp === true, rainWash: v.rainWash === true, ph: v.ph === true, minIntervals: v.minIntervals ?? 5, minGapDays: v.minGapDays ?? 0.3
    });
    return s;
}
export const GROUP_LABELS: { [field: string]: string } = {
    sun: 'Sun source', cya: 'CYA between tests', fitDays: 'Days the fit uses', temp: 'Water temperature', rainWash: 'Rain wash-in', dilution: 'Water balance',
    ph: 'pH term', steadyFc: 'Steady burn', windowDays: 'Averaging window', fcTerm: 'FC term', fcPath: 'FC inside the gap', ridge: 'Ridge strength', minIntervals: 'Fewest intervals to fit', minGapDays: 'Shortest gap'
};
const SUN_WORDS: { [k: string]: string } = { none: 'no sun', station: 'station sun', pool: 'pool sun', poolHourHigh: 'pool sun from the hour highs', clearPool: 'clear-sky pool sun', solarTemp: 'the solar sensor' };
export function changeText(field: string, from: any, to: any): string {
    const on = (x: boolean, what: string) => x ? `with ${what}` : `without ${what}`;
    switch (field) {
        case 'sun': return `${SUN_WORDS[to] || to} instead of ${SUN_WORDS[from] || from}`;
        case 'cya': return to === 'path' ? 'CYA on the path between tests instead of held at the last test' : 'CYA held at the last test instead of the path between tests';
        case 'fitDays': return `a ${to}-day fit instead of ${from}`;
        case 'windowDays': return `a ${to}-day average instead of ${from}`;
        case 'temp': return on(to, 'the water temperature factor');
        case 'rainWash': return on(to, 'the rain wash-in term');
        case 'dilution': return on(to, 'the water balance');
        case 'ph': return on(to, 'the pH term');
        case 'steadyFc': return to ? 'a steady burn per ppm of FC instead of a flat one' : 'a flat steady burn instead of one per ppm of FC';
        case 'fcTerm': { const w: { [k: string]: string } = { fcCya: 'sun x FC/CYA', fc: 'sun x FC', none: 'sun alone' }; return `${w[to] || to} instead of ${w[from] || from}`; }
        case 'fcPath': return to === 'held' ? 'FC held at the start reading inside the gap instead of following the model' : 'FC following the model inside the gap instead of held';
        default: return `${field} ${to} instead of ${from}`;
    }
}
function diffs(a: { [k: string]: any }, b: { [k: string]: any }): string[] {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return Array.from(keys).filter(k => a[k] !== b[k]);
}

// Every pair of current models that differ in exactly one setting, compared on the tests both have. The base of a pair is the one nearer the main
// model (fewer settings apart from it); on a tie, the one without the added term (a boolean off), else the first in the list.
export function oneChange(series: CompareSeries[], mainId: string | undefined): OneChangeRow[] {
    const sets = series.map(s => ({ s: s, set: settingsOf(s.def), m: byT(s) }));
    const main = sets.find(e => e.s.def.id === mainId);
    const fromMain = (e: typeof sets[0]) => main ? diffs(main.set, e.set).length : 0;
    const out: OneChangeRow[] = [];
    for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
        const d = diffs(sets[i].set, sets[j].set);
        if (d.length !== 1 || d[0] === 'kind') continue;
        const f = d[0];
        let base = sets[i], other = sets[j];
        const di = fromMain(sets[i]), dj = fromMain(sets[j]);
        if (dj < di || (dj === di && sets[i].set[f] === true && sets[j].set[f] === false)) { base = sets[j]; other = sets[i]; }
        const ts = Array.from(base.m.keys()).filter(t => other.m.has(t)).sort((a, b) => a - b);
        const bm = ts.map(t => base.m.get(t).miss), om = ts.map(t => other.m.get(t).miss);
        out.push({
            group: f, groupLabel: GROUP_LABELS[f] || f,
            change: { field: f, from: base.set[f], to: other.set[f], text: changeText(f, base.set[f], other.set[f]) },
            base: { id: base.s.def.id, version: base.s.def.version, label: base.s.def.label, mae: mean(bm.map(Math.abs)) },
            other: { id: other.s.def.id, version: other.s.def.version, label: other.s.def.label, mae: mean(om.map(Math.abs)) },
            paired: paired(om, bm)
        });
    }
    // by group (in GROUP_LABELS' order), the pairs against the main model first in each
    const order = Object.keys(GROUP_LABELS);
    const rank = (g: string) => { const k = order.indexOf(g); return k < 0 ? order.length : k; };
    out.sort((a, b) => rank(a.group) - rank(b.group) || (a.base.id === mainId ? 0 : 1) - (b.base.id === mainId ? 0 : 1));
    return out;
}
