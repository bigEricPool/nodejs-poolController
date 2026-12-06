// SWG Assist Model Bench, 2026-12-06: the History panel draws one line per model per test (each check's run up to the next one), not every run
// whole, and a redraw works the projections out again now without a check. Synthetic runs only.
import { describe, expect, it } from 'vitest';
import { stitchFcRuns } from '../src/AutoSwgBenchHistorySource';
import { autoSwgBench } from '../src/AutoSwgBench';
import { testHost } from './helpers/setup';

const H = 3600000;
// a run made at `run` from the test at `from`, an hourly point each hour from the test to 72 h past the run, valued `base + hours since the test`
function run(from: number, runAt: number, base: number) {
    const points: [number, number][] = [];
    for (let t = from; t <= runAt + 72 * H; t += H) points.push([t, base + (t - from) / H]);
    return { run: runAt, from: from, points: points };
}

describe('the stitched FC line', () => {
    it('draws each run from its check to the next, and the newest on to its end', () => {
        const T = 1000 * H;
        const pts = stitchFcRuns([run(T, T + 10 * H, 0), run(T, T + 22 * H, 100), run(T, T + 34 * H, 200)], 0, Infinity);
        // one line (one seg: the test)
        expect(new Set(pts.map(p => p.seg))).toEqual(new Set([T]));
        // times strictly increase: no point drawn twice
        for (let i = 1; i < pts.length; i++) expect(pts[i].t).toBeGreaterThan(pts[i - 1].t);
        const at = (t: number) => pts.find(p => p.t === t)!.v;
        expect(at(T)).toBe(0);                  // the first run from the test
        expect(at(T + 21 * H)).toBe(21);        // still the first run just before the second check
        expect(at(T + 22 * H)).toBe(122);       // the second run from its check
        expect(at(T + 40 * H)).toBe(240);       // the newest run
        expect(pts[pts.length - 1].t).toBe(T + 34 * H + 72 * H);
    });
    it('starts a new line at a new test, and the run before it stops there', () => {
        const T = 1000 * H, T2 = T + 30 * H;
        const pts = stitchFcRuns([run(T, T + 10 * H, 0), run(T, T + 22 * H, 100), run(T2, T2 + 4 * H, 500)], 0, Infinity);
        const first = pts.filter(p => p.seg === T), second = pts.filter(p => p.seg === T2);
        expect(first[first.length - 1].t).toBeLessThan(T2);
        expect(second[0].t).toBe(T2);
        expect(second[0].v).toBe(500);
    });
    it('keeps only the points within [from, to]', () => {
        const T = 1000 * H;
        const pts = stitchFcRuns([run(T, T + 10 * H, 0)], T + 5 * H, T + 8 * H);
        expect(pts.map(p => p.t)).toEqual([T + 5 * H, T + 6 * H, T + 7 * H, T + 8 * H]);
    });
});

describe('a redraw', () => {
    it('of the checks since a date replaces only the runs made since then', async () => {
        const h = testHost();
        const fs = require('fs'), path = require('path');
        const now = Date.now();
        const old = { t: now - 20 * 86400000, kind: 'run', run: now - 20 * 86400000, id: 'sun-45', v: 1, from: now - 21 * 86400000, points: [[now - 21 * 86400000, 9]] };
        const recent = { t: now - 2 * 86400000, kind: 'run', run: now - 2 * 86400000, id: 'sun-45', v: 1, from: now - 3 * 86400000, points: [[now - 3 * 86400000, 9]] };
        fs.mkdirSync(h.dataDir, { recursive: true });
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchFc.jsonl'), JSON.stringify(old) + '\n' + JSON.stringify(recent) + '\n');
        await autoSwgBench.redraw(now - 7 * 86400000);
        const runs = autoSwgBench.fcRuns('sun-45', now - 30 * 86400000, now);
        expect(runs.map(r => r.run)).toEqual([old.run]);
        expect(autoSwgBench.redrawState.running).toBe(false);
        expect(autoSwgBench.redrawState.total).toBe(0);
    });
    it('runs in the queue and answers when it is done', async () => {
        testHost();
        await autoSwgBench.redraw();
        expect(typeof autoSwgBench.lastRedraw).toBe('number');
        expect(autoSwgBench.runStatus().queue).toEqual({ running: undefined, waiting: [] });
    });
});
