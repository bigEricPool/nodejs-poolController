// SWG Assist Model Bench, 2026-12-08: after the trip's 15-day gap twelve models had too few intervals to fit and scored the 14-day plain average under
// their own names. A score made on such a fallback is flagged 'fallback' (left out of the bands and the comparison), older rows are judged from their
// kept fit, and the History line of a model whose last fit fell back says so.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { autoSwgBench } from '../src/AutoSwgBench';
import { testHost } from './helpers/setup';

const DAY = 86400000;

describe('scores made on a fallback fit', () => {
    it('are marked from the row, or for an older row from its kept fit; the newest fit decides the line name', () => {
        const h = testHost();
        const bench: any = autoSwgBench;
        bench.settings = undefined;
        if (bench.rowCache) bench.rowCache.clear();
        const now = Date.now(), fitT = now - 2 * DAY, oldT = now - 20 * DAY;
        const fits = [
            { t: oldT, id: 'sun-cya-30', v: 1, fit: { a: 0.5, b: 0.6, n: 7 } },
            { t: fitT, id: 'sun-cya-30', v: 1, fit: { a: 0, b: 1.12, n: 4, fallback: 'plain14', plainRate: 1.12 } },
            { t: fitT, id: 'sun-45', v: 1, fit: { a: 0.6, b: 0.39, n: 10 } }
        ];
        const scores = [
            // older rows (no fallback field): judged from their fit
            { t: now - DAY, id: 'sun-cya-30', v: 1, horizon: 'next', mode: 'nowcast', t1: now - 3 * DAY, f1: 16, test: 14, proj: 13.4, miss: 0.6, days: 2, fitAt: fitT },
            { t: oldT + DAY, id: 'sun-cya-30', v: 1, horizon: 'next', mode: 'nowcast', t1: oldT - DAY, f1: 9, test: 8, proj: 8.2, miss: -0.2, days: 2, fitAt: oldT },
            { t: now - DAY, id: 'sun-45', v: 1, horizon: 'next', mode: 'nowcast', t1: now - 3 * DAY, f1: 16, test: 14, proj: 15.1, miss: -1.1, days: 2, fitAt: fitT },
            // a new row carries it
            { t: now - DAY / 2, id: 'plain-x', v: 1, horizon: 'next', mode: 'nowcast', t1: now - 3 * DAY, f1: 16, test: 14, proj: 13.4, miss: 0.6, days: 2, fitAt: now - 5 * DAY, fallback: true }
        ];
        fs.mkdirSync(h.dataDir, { recursive: true });
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchFits.jsonl'), fits.map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), scores.map(x => JSON.stringify(x)).join('\n') + '\n');
        const out = autoSwgBench.scores(60);
        const key = (r: any) => `${r.id}@${r.fitAt === fitT ? 'new' : r.fitAt === oldT ? 'old' : 'x'}`;
        expect(Object.fromEntries(out.map(r => [key(r), !!r.fallback]))).toEqual({ 'sun-cya-30@new': true, 'sun-cya-30@old': false, 'sun-45@new': false, 'plain-x@x': true });
        expect(Array.from(autoSwgBench.fellBackNow())).toEqual(['sun-cya-30']);
        bench.settings = undefined;
    });
});
