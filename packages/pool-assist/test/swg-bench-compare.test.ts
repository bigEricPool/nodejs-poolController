// The comparisons between models (src/AutoSwgBenchCompare.ts): the same tests for every model, the main model first, a model with too few tests left
// out saying why, and the one-setting pairs with the base nearer the main model.
import { describe, expect, it } from 'vitest';
import { changeText, CompareSeries, oneChange, sameTests, verdictOf } from '../src/AutoSwgBenchCompare';
import { BenchVariant, DEFAULT_VARIANTS } from '../src/AutoSwgBenchModel';

const DAY = 86400000;
const def = (id: string) => DEFAULT_VARIANTS.find(v => v.id === id)!;
// n tests a day apart from day `from`, the miss of test k given by f(k)
const rows = (n: number, f: (k: number) => number, from = 0) => Array.from({ length: n }, (_, k) => ({ t: (from + k) * DAY, miss: f(k), days: 2 }));
let seed = 7;
const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };

describe('every model on the same tests', () => {
    it('the main model sets how many tests a model needs to be in the table', () => {
        const main: CompareSeries = { def: def('sun-cya-30'), rows: rows(4, () => 0.3, 36) };
        const live: CompareSeries = { def: def('live'), rows: rows(40, () => 0.5) };
        const t = sameTests([live, main], 'sun-cya-30');
        expect(t.n).toBe(4);
        expect(t.rows.map(r => r.id)).toEqual(['sun-cya-30', 'live']);
        expect(t.rows[1].vsMain!.verdict).toBe('few');
    });
    it('uses only the tests all included models share, the main model first, and judges each against it', () => {
        const main: CompareSeries = { def: def('sun-cya-30'), rows: rows(40, () => 0.3 + noise()) };
        const worse: CompareSeries = { def: def('plain14'), rows: rows(40, () => 1.2 + noise()) };
        const later: CompareSeries = { def: def('sun-cya-45'), rows: rows(30, () => 0.3 + noise(), 10) };   // joined on day 10: 30 of 40, kept
        const fresh: CompareSeries = { def: def('sun-cya-14'), rows: rows(5, () => 0, 35) };                // 5 of 40: left out
        const t = sameTests([worse, later, main, fresh], 'sun-cya-30');
        expect(t.n).toBe(30);
        expect(t.from).toBe(10 * DAY);
        expect(t.rows.map(r => r.id)).toEqual(['sun-cya-30', 'sun-cya-45', 'plain14']);
        expect(t.rows[0].vsMain).toBeUndefined();
        expect(t.rows.every(r => r.n === 30)).toBe(true);
        expect(t.rows[2].vsMain!.verdict).toBe('worse');
        expect(t.rows[2].vsMain!.meanDiff).toBeGreaterThan(0.5);
        expect(t.rows[2].maePerDay).toBeCloseTo(t.rows[2].mae! / 2, 6);
        expect(t.left).toEqual([expect.objectContaining({ id: 'sun-cya-14', n: 5, why: expect.stringMatching(/5 tests, under 50% of the 40 the main model has/) })]);
    });
    it('with no scores, or no main model in it, says so', () => {
        expect(sameTests([{ def: def('plain14'), rows: [] }], 'sun-cya-30').note).toBe('no scores yet');
        expect(sameTests([{ def: def('plain14'), rows: rows(10, () => 1) }], 'sun-cya-30').note).toMatch(/main model \(sun-cya-30\) is not in the table/);
    });
});

describe('one setting at a time', () => {
    const all = DEFAULT_VARIANTS.filter(v => !v.retired);
    const series = all.map(v => ({ def: v, rows: rows(20, () => noise()) }));
    const pairs = oneChange(series, 'sun-cya-30');
    const name = (p: any) => p.base.id + ' -> ' + p.other.id;
    it('finds the pairs that differ in exactly one setting, with the main model as the base', () => {
        const names = pairs.map(name);
        for (const id of ['sun-cya-30-station', 'sun-cya-30-hourHigh', 'sun-cya-30-heldCYA', 'sun-cya-30-temp', 'sun-cya-30-rainwash', 'sun-cya-14', 'sun-cya-45', 'sun-cya-30-dil'])
            expect(names).toContain('sun-cya-30 -> ' + id);
        expect(names).toContain('plain14 -> plain7');
        expect(names).toContain('plain14 -> plain14-dil');
        expect(names).toContain('swgAssist -> live-dil');
        expect(names).toContain('sun-cya-45 -> sun-cya-45-dil');
        expect(names).not.toContain('sun-cya-30 -> plain14');   // a different kind is not one setting
        expect(names.some(n => n.endsWith('-> sun-cya-30'))).toBe(false);
    });
    it('describes the change in words and groups the pairs', () => {
        const st = pairs.find(p => p.other.id === 'sun-cya-30-station')!;
        expect(st.groupLabel).toBe('Sun source');
        expect(st.change.text).toBe('station sun instead of pool sun');
        expect(pairs.find(p => p.other.id === 'sun-cya-30-dil')!.change.text).toBe('with the water balance');
        expect(pairs.find(p => p.other.id === 'sun-cya-30-heldCYA')!.change.text).toMatch(/^CYA held at the last test/);
        expect(pairs[0].group).toBe('sun');
        expect(changeText('fitDays', 30, 45)).toBe('a 45-day fit instead of 30');
    });
    it('compares on the tests both have, negative when the change misses less', () => {
        const base: CompareSeries = { def: def('sun-cya-30'), rows: rows(30, () => 1 + noise() * 0.2) };
        const better: CompareSeries = { def: def('sun-cya-30-dil'), rows: rows(20, () => 0.4 + noise() * 0.2, 10) };
        const [p] = oneChange([base, better], 'sun-cya-30');
        expect(p.paired.n).toBe(20);
        expect(p.paired.meanDiff).toBeLessThan(-0.4);
        expect(p.paired.verdict).toBe('better');
        expect(p.base.mae).toBeCloseTo(1, 0);
    });
    it('an unset field equals its default', () => {
        const a: BenchVariant = { id: 'a', version: 1, kind: 'model', sun: 'pool', cya: 'path' };
        const b: BenchVariant = { id: 'b', version: 1, kind: 'model', sun: 'pool', cya: 'path', fitDays: 30, ridge: 0.5, fcTerm: 'fcCya', temp: false };
        const c: BenchVariant = Object.assign({}, b, { id: 'c', fitDays: 45 });
        const names = oneChange([a, b, c].map(v => ({ def: v, rows: rows(3, () => 0) })), 'a').map(name);
        expect(names).toEqual(['a -> c', 'b -> c']);
    });
});

describe('the verdict', () => {
    it('needs enough tests and a clear share either way', () => {
        expect(verdictOf({ n: 7, meanDiff: -1, se: 0.1, pBetter: 1 })).toBe('few');
        expect(verdictOf({ n: 8, meanDiff: -0.2, se: 0.1, pBetter: 0.9 })).toBe('better');
        expect(verdictOf({ n: 8, meanDiff: 0.2, se: 0.1, pBetter: 0.1 })).toBe('worse');
        expect(verdictOf({ n: 30, meanDiff: -0.1, se: 0.1, pBetter: 0.5 })).toBe('unclear');
    });
    it('a clear but tiny difference is the same (under a tenth of a test step even at its far end)', () => {
        expect(verdictOf({ n: 42, meanDiff: -0.01, se: 0.01, pBetter: 0.94 })).toBe('same');
        expect(verdictOf({ n: 42, meanDiff: 0, se: 0.004, pBetter: 0.2 })).toBe('same');
        expect(verdictOf({ n: 42, meanDiff: -0.04, se: 0.01, pBetter: 0.99 })).toBe('better');   // 0.04 + 0.02 reaches past 0.05
    });
});
