// Each model's one-character tag (2026-11-22): a, b, ... in list order, kept once given, never given twice; an edit keeps it and is not a new
// version for it; a stored tag is read back.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import * as fs from 'fs';
import * as path from 'path';
import { autoSwgBench, normalizeVariant } from '../src/AutoSwgBench';
import { makeTestHost, testHost } from './helpers/setup';
import { fcLineName } from '../src/AutoSwgBenchHistorySource';
import { assignTags, BenchVariant, DAY_MS, DEFAULT_VARIANTS, EXACT_VARIANT, inputStarts, plainPath, shortNameOf, VARIANT_TAGS } from '../src/AutoSwgBenchModel';
import { dayModels, livePath } from '../src/AutoSwgBenchSim';

const m = (id: string, tag?: string): BenchVariant => Object.assign({ id, version: 1, kind: 'plain', windowDays: 14 } as BenchVariant, tag ? { tag } : {});

describe('model tags', () => {
    it('the defaults get a, b, c ... in their order, every one different', () => {
        const vs = DEFAULT_VARIANTS.map(v => Object.assign({}, v));
        expect(assignTags(vs)).toBe(true);
        expect(vs.map(v => v.tag).join('')).toBe(VARIANT_TAGS.slice(0, vs.length));
        expect(vs[0].id).toBe('live');
        expect(vs[0].tag).toBe('a');
        expect(assignTags(vs)).toBe(false);
    });
    it('keeps the tags given and gives a new model the next free one, never a used one', () => {
        const vs = [m('x', 'a'), m('y', 'c'), m('z')];
        expect(assignTags(vs)).toBe(true);
        expect(vs.map(v => v.tag)).toEqual(['a', 'c', 'b']);
        vs.push(m('w'));
        assignTags(vs);
        expect(vs[3].tag).toBe('d');
    });
    it('a duplicate keeps the first holder\'s and the later one gets a new one', () => {
        const vs = [m('x', 'a'), m('y', 'a')];
        assignTags(vs);
        expect(vs.map(v => v.tag)).toEqual(['a', 'b']);
    });
    it('past 62 models a model has no tag', () => {
        const vs = Array.from({ length: 63 }, (_, k) => m('m' + k));
        assignTags(vs);
        expect(vs[61].tag).toBe('9');
        expect(vs[62].tag).toBeUndefined();
    });
    it('normalizeVariant reads a stored tag of one tag character and drops anything else', () => {
        expect(normalizeVariant({ id: 'x', kind: 'plain', tag: 'q' })!.tag).toBe('q');
        expect(normalizeVariant({ id: 'x', kind: 'plain', tag: 'ab' })!.tag).toBeUndefined();
        expect(normalizeVariant({ id: 'x', kind: 'plain', tag: '#' })!.tag).toBeUndefined();
    });
});

describe('the bench settings keep the tags', () => {
    const fresh = () => { (autoSwgBench as any).settings = undefined; };
    it('a saved list without tags gets them and saves them; an edit keeps the tag and its version; a new model gets the next free one', () => {
        const h = testHost();
        const file = path.join(h.dataDir, 'autoSwgBench.json');
        fs.writeFileSync(file, JSON.stringify({ variants: [{ id: 'plain7', version: 1, kind: 'plain', windowDays: 7 }, { id: 'live', version: 1, kind: 'live' }] }));
        fresh();
        const s = autoSwgBench.getSettings();
        expect(s.variants.slice(0, 2).map(v => [v.id, v.tag])).toEqual([['plain7', 'a'], ['live', 'b']]);
        // the old model a (SWG Assist's own projection) is now the copy, at version 2, and the exact model joins with the next free letter
        expect([s.variants[1].kind, s.variants[1].version]).toEqual(['copy', 2]);
        const exact = s.variants.find(v => v.id === EXACT_VARIANT)!;
        expect([exact.kind, exact.version, typeof exact.tag]).toEqual(['live', 1, 'string']);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.variants[0].tag).toBe('a');
        // read back as saved
        fresh();
        const again = autoSwgBench.getSettings().variants.map(v => v.id + ':' + v.tag);
        expect(again).toEqual(s.variants.map(v => v.id + ':' + v.tag));
        // a label edit, sent with another tag: same tag, same version
        const next = autoSwgBench.putSettings({ variants: [{ id: 'plain7', kind: 'plain', windowDays: 7, label: 'Seven', tag: 'z' }] });
        const p7 = next.variants.find(v => v.id === 'plain7')!;
        expect([p7.tag, p7.version, p7.label]).toEqual(['a', 1, 'Seven']);
        // a definition edit: a new version, the same tag
        const p7b = autoSwgBench.putSettings({ variants: [{ id: 'plain7', kind: 'plain', windowDays: 8 }] }).variants.find(v => v.id === 'plain7')!;
        expect([p7b.tag, p7b.version]).toEqual(['a', 2]);
        // a new model: the next tag after every one in use
        const all = autoSwgBench.putSettings({ variants: [{ id: 'copy-1', kind: 'plain', windowDays: 10, tag: 'a' }] }).variants;
        const used = all.filter(v => v.id !== 'copy-1').map(v => v.tag);
        const nv = all.find(v => v.id === 'copy-1')!;
        expect(used).not.toContain(nv.tag);
        expect(nv.tag).toBe(VARIANT_TAGS[all.length - 1]);
        fresh();
    });
    it('with no saved settings nothing is written', () => {
        const h = testHost();
        fresh();
        expect(autoSwgBench.getSettings().variants[0].tag).toBe('a');
        expect(fs.existsSync(path.join(h.dataDir, 'autoSwgBench.json'))).toBe(false);
        fresh();
    });
});

describe('short names', () => {
    it('are made from what each default model does, all different', () => {
        const names = DEFAULT_VARIANTS.map(v => [v.id, shortNameOf(v)]);
        expect(Object.fromEntries(names)).toMatchObject({
            'live': 'day-weighted avg 14d', 'plain14': 'flat avg 14d', 'plain7': 'flat avg 7d', 'live-dil': 'SWG Assist +water', 'plain14-dil': 'flat avg +water 14d',
            [EXACT_VARIANT]: 'SWG Assist',
            'sun-cya-30': 'sun x FC/CYA 30d', 'sun-cya-30-heldCYA': 'sun x FC/CYA held CYA 30d', 'sun-cya-30-station': 'station sun x FC/CYA 30d',
            'sun-cya-30-temp': 'sun x FC/CYA x temp 30d', 'sun-cya-30-rainwash': 'sun x FC/CYA +rain 30d', 'sun-cya-30-dil': 'sun x FC/CYA +water 30d',
            'sun-45': 'sun 45d', 'solar-45': 'solar 45d', 'solar-cya-45': 'solar x FC/CYA 45d', 'sun-ph-45': 'sun +pH 45d'
        });
        expect(new Set(names.map(n => n[1])).size).toBe(names.length);
    });
    it('a short name of its own wins, and changing it is not a new version', () => {
        expect(shortNameOf(Object.assign({}, DEFAULT_VARIANTS[3], { short: 'main' }))).toBe('main');
        expect(normalizeVariant({ id: 'x', kind: 'plain', short: '  ' + 'y'.repeat(30) })!.short).toBe('y'.repeat(24));
        testHost();
        (autoSwgBench as any).settings = undefined;
        const before = autoSwgBench.getSettings().variants.find(v => v.id === 'sun-45')!;
        const after = autoSwgBench.putSettings({ variants: [Object.assign({}, before, { short: 'best so far' })] }).variants.find(v => v.id === 'sun-45')!;
        expect([after.version, after.short, after.tag]).toEqual([before.version, 'best so far', before.tag]);
        (autoSwgBench as any).settings = undefined;
    });
    it('the History lines of the logged FC projections are named by letter and short name', () => {
        const vs = DEFAULT_VARIANTS.map(v => Object.assign({}, v));
        assignTags(vs);
        expect(fcLineName(vs.find(v => v.id === 'sun-cya-30'))).toBe('Bench FC d: sun x FC/CYA 30d');
        expect(fcLineName(vs.find(v => v.id === 'sun-45'))).toBe('Bench FC o: sun 45d');
        expect(fcLineName({ id: 'x', version: 1, kind: 'plain', windowDays: 7 })).toBe('Bench FC flat avg 7d');
        expect(fcLineName(vs.find(v => v.id === 'live'), 21)).toBe('Bench FC a: day-weighted avg 21d');
    });
    it("every model not retired logs its FC projections, SWG Assist's own and the plain averages too", () => {
        testHost();
        (autoSwgBench as any).settings = undefined;
        const ids = autoSwgBench.fcVariants().map(v => v.id);
        expect(ids).toEqual(expect.arrayContaining(['live', 'plain14', 'plain7', 'live-dil', 'sun-cya-30', EXACT_VARIANT]));
        (autoSwgBench as any).settings = undefined;
    });
    it("model a's path: the reading moved on by the weight x (the cell's chlorine less the burn per day equivalent), liquid chlorine at full weight", () => {
        const t0 = new Date(2026, 10, 20, 0, 0).getTime();
        const rows = Array.from({ length: 48 }, (_, k) => ({ t: t0 + (k + 1) * 3600000, gen: k === 30 ? 1.25 : 0.25, genFrom: 'log', frac: 1, clear: 0 } as any));
        const dm = dayModels(28.5, -81.5);
        const pts: [number, number][] = [];
        const end = livePath(rows, dm, 3, 0.65, [{ t: t0 + 30.5 * 3600000, ppm: 1 }], t0, 8, t0 + 48 * 3600000, undefined, 0, (t, fc) => pts.push([t, fc]));
        const de = dm(t0).dayEq(t0, t0 + DAY_MS) + dm(t0 + DAY_MS).dayEq(t0 + DAY_MS, t0 + 2 * DAY_MS);
        expect(end).toBeCloseTo(8 + 0.65 * (48 * 0.25 - 3 * de) + 1, 6);
        expect(pts.length).toBe(48);
        // the water balance: an hour at 0.99 takes 1% of FC off, the average's own dilution is given back
        const wet = livePath(rows.slice(0, 1), dm, 0, 1, [], t0, 8, t0 + 3600000, () => 0.99, 0.24, () => {});
        expect(wet).toBeCloseTo(8 + 0.25 - 0.08 + 0.01, 6);
    });
});

describe('the logged FC projections of SWG Assist, its copy and the plain averages', () => {
    const H = 3600000, T0 = new Date(2026, 9, 20).getTime();
    const readings = Array.from({ length: 12 }, (_, k) => ({ t: T0 + k * 2 * DAY_MS + 9 * H, fc: k % 2 ? 7 : 8.5 }));
    const last = readings[readings.length - 1];
    const now = last.t + 13 * H;
    // SWG Assist's run in force: applied 2 hours after the last test, hourly points from then to now, and its record's numbers
    const run = last.t + 2 * H;
    const points: any[] = [{ t: last.t, fc: last.fc, kind: 'lead', run: run }, { t: run, fc: 8.4, kind: 'after', run: run }];
    for (let t = Math.ceil(run / H) * H + H; t <= now; t += H) points.push({ t: t, fc: 8.4 - (t - run) / DAY_MS, kind: 'hourly', run: run });
    const record = { source: 'auto', appliedAt: new Date(run).toISOString(), outputs: { avgConsumptionPpmPerDay: 1.8, projectionWeight: 0.6, projectedCurrentFc: 8.4, mostRecentFc: { ts: new Date(last.t).toISOString(), value: last.fc } } };
    const setUp = () => {
        const base = makeTestHost();
        testHost({
            config: Object.assign({}, base.config, { location: () => ({ latitude: 28.5, longitude: -81.5 }), autoSwg: () => ({ gallons: 0, swgLbsPerDay: 0, shareCode: false, windowDays: 14, projectionWeight: 0.65 }) }),
            data: Object.assign({}, base.data, { projectionPoints: () => points, swgHistory: () => [record] }),
            // SWG Assist's own calculation, for the copy (model a): its burn, its weight and its FC now, from the last test
            shared: Object.assign({}, base.shared, { swgAssistProjector: () => async (asOf: number) => ({ fc: 8.1, burn: 1.7, weight: 0.65, reading: { t: last.t, fc: last.fc } }) })
        });
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        const rows: any[] = [];
        for (let t = T0 + H; t <= now; t += H) { const h = new Date(t).getHours(); rows.push({ t: t, gen: h > 8 && h <= 18 ? 0.12 : 0, genFrom: 'log', frac: 1, clear: 0 }); }
        const genBetween = (a: number, b: number) => rows.filter(r => r.t > a && r.t <= b).reduce((s, r) => s + r.gen, 0);
        const intervals = readings.slice(1).map((r, k) => ({ t1: readings[k].t, f1: readings[k].fc, t2: r.t, f2: r.fc, gen: genBetween(readings[k].t, r.t) }));
        const inp: any = { readings: readings, rows: rows, intervals: intervals, cyaSrc: [], gallons: 0,
            sources: { chlorine: [], swgEntries: [{ ts: T0, ppmPerDay: 1.2, hrs: 10, pct: 50 }] } };
        return inp;
    };
    it('a check logs a run for every model with what it needs, from the reading through 3 days ahead', async () => {
        const inp = setUp();
        const vs = autoSwgBench.getSettings().variants;
        const fits = (await Promise.all(vs.filter(v => v.kind === 'plain' || v.kind === 'copy').map(v => (autoSwgBench as any).fitAt(v, inp, now, false)))).filter((x: any) => x);
        // the copy's fit is SWG Assist's own numbers, and its run is at SWG Assist's FC now with SWG Assist's burn
        expect(fits.find((f: any) => f.id === 'live').fit).toMatchObject({ b: 1.7, w: 0.65, fcNow: 8.1, from: last.t });
        await (autoSwgBench as any).fcProjections(inp, fits, now);
        for (const id of ['live', 'plain14', 'plain7', 'live-dil', 'plain14-dil', EXACT_VARIANT]) {
            const runs = autoSwgBench.fcRuns(id, now - DAY_MS, now + DAY_MS);
            expect(runs.length, id).toBe(1);
            const pts = runs[0].points;
            expect(pts[0], id).toEqual([last.t, last.fc]);
            expect(pts[pts.length - 1][0], id).toBe(now + 3 * DAY_MS);
            expect(typeof runs[0].b24, id).toBe('number');
        }
        const copyRun = autoSwgBench.fcRuns('live', now - DAY_MS, now + DAY_MS)[0];
        expect(copyRun.points.find((p: any) => p[0] === now)).toEqual([now, 8.1]);
        expect(copyRun.b24).toBe(1.7);
        // the models have no fit here, so they log nothing
        expect(autoSwgBench.fcRuns('sun-cya-30', now - DAY_MS, now + DAY_MS).length).toBe(0);
        (autoSwgBench as any).settings = undefined;
    });
    it("the exact model's line is SWG Assist's own points up to now, then its own rule with its burn and weight; its b24 is that burn", async () => {
        const inp = setUp();
        await (autoSwgBench as any).fcProjections(inp, [], now);
        const r = autoSwgBench.fcRuns(EXACT_VARIANT, now - DAY_MS, now + DAY_MS)[0];
        expect(r.b24).toBe(1.8);
        expect(r.from).toBe(last.t);
        // every logged point is on the line as SWG Assist logged it
        for (const p of points.filter(p => p.kind !== 'lead')) expect(r.points.find((x: any) => x[0] === p.t), String(p.t)).toEqual([p.t, Math.round(p.fc * 100) / 100]);
        // ahead: the newest point moved on by 0.6 x (made - 1.8 a daylight-weighted day); the rows ahead carry no chlorine here, so it only falls
        const tl = points[points.length - 1];
        const dm = dayModels(28.5, -81.5);
        const step = r.points.find((x: any) => x[0] === tl.t + H);
        const made = inp.rows.find((x: any) => x.t === tl.t + H);
        const expected = Math.max(0, tl.fc + 0.6 * ((made ? made.gen : 0) - 1.8 * dm(tl.t).dayEq(tl.t, tl.t + H)));
        expect(step[1]).toBeCloseTo(expected, 2);
        // the control input SWG Assist's shadow reads: its run, the test it started from, and the calculation's burn
        const ci = autoSwgBench.controlInputOf(now + 60000, EXACT_VARIANT)!;
        expect([ci.fromReading.t, ci.fromReading.fc, ci.burnPerDay]).toEqual([last.t, last.fc, 1.8]);
        (autoSwgBench as any).settings = undefined;
    });
    it("the active model's estimate: only that model is worked out before SWG Assist's calculation, every other one after the apply", async () => {
        const inp = setUp();
        const bench: any = autoSwgBench;
        const s = bench.getSettings();
        s.enabled = true;
        const real = { fitAt: bench.fitAt, warmFor: bench.warmFor, gather: bench.gatherInputsAsync, gate: bench.gateOpen };
        const fitted: string[] = [];
        bench.fitAt = async (v: any, i: any, t: number, replay: boolean) => { fitted.push(v.id); return real.fitAt.call(bench, v, i, t, replay); };
        bench.warmFor = async () => { };
        bench.gatherInputsAsync = async () => inp;
        bench.gateOpen = () => true;
        const runsAt = (t: number) => bench.readRows('autoSwgBenchFc.jsonl').filter((r: any) => r.kind === 'run' && r.run === t).map((r: any) => r.id).sort();
        try {
            const e = await autoSwgBench.estimateAt(now, 'plain14');
            expect(fitted).toEqual(['plain14']);
            expect(runsAt(now)).toEqual(['plain14']);
            expect(e.unavailable).toBeUndefined();
            expect([e.run, e.fromReading!.t, e.version, typeof e.fcNow, typeof e.burnPerDay]).toEqual([now, last.t, 1, 'number', 'number']);
            expect(e.points!.length).toBeGreaterThan(24);
            expect(e.points!.every(p => p.t >= now)).toBe(true);
            // the active one could not be used: the backup is asked the same way
            await autoSwgBench.estimateAt(now + 1000, 'plain7');
            expect(fitted).toEqual(['plain14', 'plain7']);
            // after the apply: every other model not retired, and SWG Assist's own projection (which now has the apply); not the two again
            fitted.length = 0;
            await autoSwgBench.onCheck(now + 60000);
            expect(fitted).toEqual(expect.arrayContaining(['live', 'plain14-dil', 'sun-cya-30']));
            expect(fitted.filter(id => id === 'plain14' || id === 'plain7')).toEqual([]);
            expect(runsAt(now + 60000)).toEqual(expect.arrayContaining(['live', 'plain14-dil', EXACT_VARIANT]));
            // the next check, with no estimate before it, does them all
            fitted.length = 0;
            await autoSwgBench.onCheck(now + 2 * 3600000);
            expect(fitted).toEqual(expect.arrayContaining(['plain14', 'plain7', 'live']));
            expect((await autoSwgBench.estimateAt(now, EXACT_VARIANT)).unavailable).toMatch(/SWG Assist's own projection/);
            // the per-FC copy can drive SWG Assist like any model: its burn is the calculation's at the FC now, per ppm of its window's mean FC
            const ef = await autoSwgBench.estimateAt(now + 3 * 3600000, 'live-fc');
            expect(ef.unavailable).toBeUndefined();
            const ffit = bench.readRows('autoSwgBenchFits.jsonl').filter((r: any) => r.id === 'live-fc').pop().fit;
            expect(typeof ffit.fcRef).toBe('number');
            expect(ef.burnPerDay).toBeCloseTo(Math.round(1.7 * ffit.fcNow / ffit.fcRef * 100) / 100, 2);
            expect((await autoSwgBench.estimateAt(now, 'nope')).unavailable).toMatch(/no model nope/);
            s.enabled = false;
            expect((await autoSwgBench.estimateAt(now, 'plain14')).unavailable).toMatch(/off/);
        }
        finally { Object.assign(bench, { fitAt: real.fitAt, warmFor: real.warmFor, gatherInputsAsync: real.gather, gateOpen: real.gate }); bench.estimated = undefined; bench.settings = undefined; }
    });
    // 2026-12-08: the check after an apply ran 90 s before the archive brought in the new test, and every line kept starting from the test before it
    it('a new test the lines do not start from yet: the scoring draws them again from it, on the last fit of each model; once', async () => {
        const inp = setUp();
        const bench: any = autoSwgBench;
        const s = bench.getSettings();
        s.enabled = true;
        const real = { warmFor: bench.warmFor, gather: bench.gatherInputsAsync, gate: bench.gateOpen };
        const before = last.t - 3 * H;
        const older: any = Object.assign({}, inp, { readings: readings.slice(0, -1), intervals: inp.intervals.slice(0, -1) });
        try {
            bench.warmFor = async () => { };
            bench.gateOpen = () => true;
            // the check before the test: fits frozen and lines drawn from the test before
            const fits = (await Promise.all(s.variants.filter((v: any) => v.kind === 'plain').map((v: any) => bench.fitAt(v, older, before, false)))).filter((x: any) => x);
            bench.appendRows('autoSwgBenchFits.jsonl', fits);
            await bench.fcProjections(older, fits, before);
            expect(autoSwgBench.fcRuns('plain14', before - DAY_MS, now)[0].from).toBe(readings[readings.length - 2].t);
            // the test arrives: scored, and the lines drawn again from it
            bench.gatherInputsAsync = async () => inp;
            await autoSwgBench.onReadings(now);
            const runs = autoSwgBench.fcRuns('plain14', before - DAY_MS, now + DAY_MS);
            expect(runs.length).toBe(2);
            expect(runs[1]).toMatchObject({ run: now, from: last.t, afterTest: true });
            expect(runs[1].points[0]).toEqual([last.t, last.fc]);
            expect(autoSwgBench.fcRuns('plain7', before - DAY_MS, now + DAY_MS).pop().from).toBe(last.t);
            // scoring again with no newer test draws nothing more
            await autoSwgBench.onReadings(now + H);
            expect(autoSwgBench.fcRuns('plain14', before - DAY_MS, now + DAY_MS).length).toBe(2);
        }
        finally { Object.assign(bench, { warmFor: real.warmFor, gatherInputsAsync: real.gather, gateOpen: real.gate }); s.enabled = false; bench.settings = undefined; }
    });
    it("when an active model set the %, the exact model (SWG Assist as it ran) takes that model's burn", async () => {
        const saved = record.outputs;
        record.outputs = Object.assign({}, saved, { avgConsumptionPpmPerDay: 3.1, control: { model: 'model.fc.bench:plain14', builtIn: { fcNow: 8.4, burnPerDay: 1.8, maintenancePct: 30 } } }) as any;
        try {
            const inp = setUp();
            await (autoSwgBench as any).fcProjections(inp, [], now);
            expect(autoSwgBench.fcRuns(EXACT_VARIANT, now - DAY_MS, now + DAY_MS)[0].b24).toBe(3.1);
        }
        finally { record.outputs = saved; (autoSwgBench as any).settings = undefined; }
    });
    it("the line of a run a model drove (lineAt): its fit frozen at that check, from its test through what the cell made since", async () => {
        const inp = setUp();
        const bench: any = autoSwgBench;
        const real = { warmFor: bench.warmFor, gather: bench.gatherInputsAsync };
        bench.warmFor = async () => { };
        bench.gatherInputsAsync = async () => inp;
        try {
            const vs = autoSwgBench.getSettings().variants;
            const plain = vs.find(v => v.id === 'plain14')!, copyV = vs.find(v => v.id === 'live')!, copyFc = vs.find(v => v.id === 'live-fc')!;
            const fits = (await Promise.all([plain, copyV, copyFc].map(v => bench.fitAt(v, inp, now, false)))).filter((x: any) => x);
            bench.appendRows('autoSwgBenchFits.jsonl', fits);
            const times = [last.t - H, now - 3 * H, now - H, now];
            // the plain average: its path from the test with the rate frozen at the check
            const pts: [number, number][] = [];
            plainPath(plain, fits[0].fit.b, inp.rows, last.t, last.fc, now, (i: number) => inp.rows[i].dil, (t: number, fc: number) => { pts.push([t, fc]); });
            const got: any = await autoSwgBench.lineAt('plain14', plain.version, now, times);
            expect(got.map((p: any) => p.t)).toEqual([now - 3 * H, now - H, now]);   // the time before the test is left out
            expect(got[2].fc).toBeCloseTo(pts[pts.length - 1][1], 2);
            // the copy: SWG Assist's own calculation at each time (the stand-in gives 8.1)
            expect(((await autoSwgBench.lineAt('live', copyV.version, now, [now - H, now])) as any).map((p: any) => p.fc)).toEqual([8.1, 8.1]);
            // the per-FC copy: the same line moved by the per-FC burn, so at the check it is the FC its fit froze (not the calculation's 8.1)
            const fcFit = fits.find((f: any) => f.id === 'live-fc').fit;
            const lf: any = await autoSwgBench.lineAt('live-fc', copyFc.version, now, [last.t, now]);
            expect(lf.unavailable).toBeUndefined();
            expect(lf[0]).toEqual({ t: last.t, fc: last.fc });
            expect(lf[1].fc).toBeCloseTo(fcFit.fcNow, 2);
            expect(lf[1].fc).not.toBeCloseTo(8.1, 2);
            // no fit from that check, or SWG Assist's own projection: why not
            expect(((await autoSwgBench.lineAt('plain14', plain.version, now - H, [now])) as any).unavailable).toMatch(/no fit/);
            expect(((await autoSwgBench.lineAt('plain14', plain.version + 1, now, [now])) as any).unavailable).toMatch(/no fit/);
        }
        finally { bench.warmFor = real.warmFor; bench.gatherInputsAsync = real.gather; bench.settings = undefined; }
    });
    it("a replay uses the water balance as it was known at each check (fits) and at each test (scores), for the models with it", async () => {
        const inp: any = setUp();
        const bench: any = autoSwgBench;
        inp.starts = inputStarts(inp.rows); inp.cyaSrc = { tests: [{ t: readings[0].t, ppm: 70 }], path: () => () => 70 }; inp.skipFit = () => false; inp.skipFitTrips = () => false;
        // a stand-in balance whose factor depends on when it was worked out: by asOf the concentration rose asOf/1e12 a row
        inp.cyaPathAt = (asOf: number) => ({ water: { t: inp.rows.map((r: any) => r.t), logConc: inp.rows.map((r: any, i: number) => i * asOf / 1e15) } });
        const k1 = bench.asKnownAt(inp, now), k2 = bench.asKnownAt(inp, now - DAY_MS);
        expect(k1.rows[5].dil).toBeCloseTo(Math.exp(now / 1e15), 12);
        expect(k2.rows[5].dil).toBeCloseTo(Math.exp((now - DAY_MS) / 1e15), 12);
        expect(bench.asKnownAt(inp, now)).toBe(k1);                       // kept
        expect([k1.readings, k1.base, k1.rows === inp.rows]).toEqual([inp.readings, inp, false]);
        expect(bench.projectorFor(k1)).toBe(bench.projectorFor(inp));     // one SWG Assist calculation per input set, not per copy
        // in a replay: asked at the checks and the tests, only for the models with the water balance
        const real = { asKnownAt: bench.asKnownAt, warmFor: bench.warmFor, gather: bench.gatherInputsAsync };
        const asked: string[] = [];
        bench.asKnownAt = function (i: any, t: number) { asked.push(String(t)); return real.asKnownAt.call(bench, i, t); };
        bench.warmFor = async () => { };
        bench.gatherInputsAsync = async () => inp;
        try {
            await bench.runReplay(readings[6].t);
            expect(bench.replayState.error).toBeUndefined();

            const dil = autoSwgBench.getSettings().variants.filter(v => !v.retired && v.kind !== 'live' && v.dilution).length;
            const tests = readings.filter((r, k) => k > 0 && r.t >= readings[6].t);
            expect(asked.length).toBeGreaterThanOrEqual(dil * tests.length);   // each test at least once per such model
            for (const r of tests) expect(asked).toContain(String(r.t));
        }
        finally { Object.assign(bench, { asKnownAt: real.asKnownAt, warmFor: real.warmFor, gatherInputsAsync: real.gather }); bench.settings = undefined; bench.replayState = { running: false }; bench.knownAt = []; }
    });
    it('without a record of the run in force the exact model logs nothing', async () => {
        const inp = setUp();
        const base = makeTestHost();
        testHost({ config: Object.assign({}, base.config, { location: () => ({ latitude: 28.5, longitude: -81.5 }) }), data: Object.assign({}, base.data, { projectionPoints: () => points, swgHistory: () => [] }) });
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        await (autoSwgBench as any).fcProjections(inp, [], now);
        expect(autoSwgBench.fcRuns(EXACT_VARIANT, now - DAY_MS, now + DAY_MS).length).toBe(0);
        (autoSwgBench as any).settings = undefined;
    });
});

describe('model a becomes the copy', () => {
    it("its old live scores (SWG Assist's own) move to the exact model; replay rows and later versions stay", () => {
        const h = testHost();
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBench.json'), JSON.stringify({ variants: [{ id: 'live', version: 1, kind: 'live', tag: 'a' }] }));
        const row = (o: any) => JSON.stringify(Object.assign({ t: 1, id: 'live', v: 1, horizon: 'next', mode: 'live', t1: 0, f1: 8, test: 7, proj: 7.5, miss: -0.5, days: 1 }, o));
        (autoSwgBench as any).rowCache.clear();
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), [row({}), row({ t: 2 }), row({ t: 3, replay: true, mode: 'nowcast' }), row({ t: 4, v: 2, mode: 'nowcast' })].join('\n') + '\n');
        (autoSwgBench as any).settings = undefined;
        const s = autoSwgBench.getSettings();
        const a = s.variants.find(v => v.id === 'live')!;
        expect([a.kind, a.version, a.tag]).toEqual(['copy', 2, 'a']);
        const rows = fs.readFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
        expect(rows.map(r => [r.t, r.id, r.v])).toEqual([[1, EXACT_VARIANT, 1], [2, EXACT_VARIANT, 1], [3, 'live', 1], [4, 'live', 2]]);
        // read again: nothing more to move
        (autoSwgBench as any).settings = undefined;
        expect(autoSwgBench.getSettings().variants.find(v => v.id === 'live')!.version).toBe(2);
        (autoSwgBench as any).settings = undefined;
    });
});

describe('a check works from what was known when it was triggered', () => {
    it("the SWG % entries and the liquid chlorine logged after the trigger time are not among a check's inputs", () => {
        const T1 = new Date(2026, 10, 18, 10).getTime(), H = 3600000;
        const base = makeTestHost();
        testHost({
            config: Object.assign({}, base.config, { autoSwg: () => ({ gallons: 15000, swgLbsPerDay: 1.47, shareCode: false, creditChlorineAdditions: true }) }),
            data: Object.assign({}, base.data, {
                swgEvents: () => [{ ts: new Date(T1 - 48 * H), ppmPerDay: 2, hrs: 10, pct: 40 }, { ts: new Date(T1 + 5 * 60000), ppmPerDay: 3, hrs: 10, pct: 60 }],
                chlorineAdditions: () => [{ ts: new Date(T1 - 24 * H), percent: 10, ml: 1000 }, { ts: new Date(T1 + 60000), percent: 10, ml: 1000 }],
                // SWG Assist's own % change, applied a minute after the check was triggered
                swgHistory: () => [{ source: 'auto', appliedAt: new Date(T1 + 60000).toISOString(), appliedPct: 55 }],
                toLocalSwgEntries: () => [{ ts: new Date(T1 + 60000).toISOString(), ppmPerDay: 2.7, hrs: 10, pct: 55 }]
            })
        });
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        const inp = autoSwgBench.gatherInputs(T1 - 72 * H, T1);
        expect(inp.sources.swgEntries.map((e: any) => e.pct)).toEqual([40]);
        expect(inp.sources.chlorine.map((c: any) => c.ts)).toEqual([T1 - 24 * H]);
        // a check an hour later sees them (the PoolMath entry within an hour of SWG Assist's own change gives way to it, as SWG Assist merges them)
        const later = autoSwgBench.gatherInputs(T1 - 72 * H, T1 + H);
        expect(later.sources.swgEntries.map((e: any) => e.pct)).toEqual([40, 55]);
        expect(later.sources.chlorine.length).toBe(2);
        (autoSwgBench as any).settings = undefined;
    });
});

describe("the scoreboard's baseline is model a, SWG Assist's own calculation", () => {
    it('every model is compared against model a on the same tests, live and replay; model a is the baseline; SWG Assist as it ran is compared too', () => {
        const h = testHost();
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        const vs = autoSwgBench.getSettings().variants;
        const ver = (id: string) => vs.find(v => v.id === id)!.version;
        const rows: any[] = [];
        const T0 = Date.now() - 40 * DAY_MS;
        for (let k = 0; k < 12; k++) {
            const t = T0 + k * 2 * DAY_MS;
            const r = (id: string, mode: string, miss: number, replay?: boolean) => rows.push(Object.assign({ t: t, id: id, v: ver(id), horizon: 'next', mode: mode, t1: t - 2 * DAY_MS, f1: 8, test: 8 - miss, proj: 8, miss: miss, days: 2, gen: 2, cov: 1 }, replay ? { replay: true } : {}));
            r('live', 'nowcast', k % 2 ? 0.8 : -0.8);
            r('plain14', 'nowcast', k % 2 ? 0.3 : -0.3);
            r(EXACT_VARIANT, 'live', k % 2 ? 0.5 : -0.5);
            r('live', 'nowcast', k % 2 ? 0.6 : -0.6, true);
            r('plain14', 'nowcast', k % 2 ? 0.4 : -0.4, true);
        }
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        const b = autoSwgBench.scoreboard();
        expect(b.baseline).toMatchObject({ id: 'live', tag: 'a' });
        const of = (id: string) => b.variants.find((v: any) => v.id === id);
        // plain14 misses 0.5 less than model a live (0.3 against 0.8), 0.2 less in replay (0.4 against 0.6), on all 12 tests
        expect([of('plain14').live.all.next.vsBase.n, Math.round(of('plain14').live.all.next.vsBase.meanDiff * 100) / 100]).toEqual([12, -0.5]);
        expect([of('plain14').replay.next.vsBase.n, Math.round(of('plain14').replay.next.vsBase.meanDiff * 100) / 100]).toEqual([12, -0.2]);
        // SWG Assist as it ran against the built-in calculation: 0.5 against 0.8
        expect(Math.round(of(EXACT_VARIANT).live.all.next.vsBase.meanDiff * 100) / 100).toBe(-0.3);
        expect(of('live').live.all.next.vsBase.note).toBe('this is the baseline');
        (autoSwgBench as any).settings = undefined;
    });
});

describe('the scoreboard over a period: the tests due and scored, and the earlier versions', () => {
    it('each period has its figures, how many of the tests due were scored, and the earlier versions scored in it', () => {
        const now = Date.now(), H = 3600000;
        // a test every 2 days for 100 days
        const times = Array.from({ length: 50 }, (_, k) => now - (100 - 2 * k) * DAY_MS + 9 * H).filter(t => t < now);
        const base = makeTestHost();
        const h = testHost({ data: Object.assign({}, base.data, { fcReadings: () => times.map(t => ({ ts: new Date(t), value: 8 })) }) });
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        const v = autoSwgBench.getSettings().variants.find(x => x.id === 'sun-cya-30')!;
        const cur = v.version, old = cur - 1;
        // version `old` fitted from the start and scored on the tests until 40 days ago; the current version fitted from 40 days ago and scored on all
        // its tests but two in the last 30 days (njsPC was down)
        const t40 = now - 40 * DAY_MS;
        const fits = [{ t: times[0] - H, id: v.id, v: old, fit: { a: 0, b: 1, n: 1 } }, { t: t40, id: v.id, v: cur, fit: { a: 0, b: 1, n: 1 } }];
        const row = (t: number, ver: number, miss: number) => ({ t: t, id: v.id, v: ver, horizon: 'next', mode: 'nowcast', t1: t - 2 * DAY_MS, f1: 8, test: 8, proj: 8 - miss, miss: miss, days: 2, gen: 2, cov: 1 });
        const mine = times.filter(t => t > t40);
        const missed = mine.filter(t => t > now - 30 * DAY_MS).slice(0, 2);
        const rows = times.filter(t => t <= t40 && t > times[0]).map(t => row(t, old, 0.9)).concat(mine.filter(t => missed.indexOf(t) < 0).map(t => row(t, cur, 0.4)));
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchFits.jsonl'), fits.map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        const b = autoSwgBench.scoreboard();
        const sv = b.variants.find((x: any) => x.id === v.id);
        expect(Object.keys(sv.live)).toEqual(['d30', 'd60', 'd90', 'd180', 'all']);
        const in30 = times.filter(t => t > now - 30 * DAY_MS).length, since40 = mine.length;
        expect(sv.live.d30.tests).toMatchObject({ due: in30, scored: in30 - 2 });
        expect(sv.live.all.tests).toMatchObject({ due: since40, scored: since40 - 2 });
        expect(sv.live.d30.next.n).toBe(in30 - 2);
        expect(Math.round(sv.live.all.next.mae * 100) / 100).toBe(0.4);
        // the earlier version shows in the periods that reach back past 40 days, with its own figures; not in the last 30
        expect(sv.live.d30.earlier).toEqual([]);
        expect(sv.live.d90.earlier.map((e: any) => [e.version, Math.round(e.mae * 100) / 100])).toEqual([[old, 0.9]]);
        expect(sv.live.d60.earlier[0].n).toBe(times.filter(t => t <= t40 && t >= now - 60 * DAY_MS).length);
        // the comparisons are worked out per period
        expect(Object.keys(b.comparisons.live)).toEqual(['d30', 'd60', 'd90', 'd180', 'all']);
        expect(b.comparisons.replay.sameTests).toBeDefined();
        (autoSwgBench as any).settings = undefined;
    });
});

describe('the scoreboard\'s trip view (2026-12-08)', () => {
    it('lists the trips in the FC history and each model\'s trip pairs, live and replay, apart from its headline figures', () => {
        const now = Date.now(), H = 3600000;
        // tests every 2 days, a 15-day trip, then every 2 days again; and a 25-day gap earlier, longer than a trip
        const times = [now - 70 * DAY_MS, now - 45 * DAY_MS, now - 43 * DAY_MS, now - 41 * DAY_MS, now - 26 * DAY_MS, now - 24 * DAY_MS, now - 22 * DAY_MS].map(t => t + 9 * H);
        const base = makeTestHost();
        const h = testHost({ data: Object.assign({}, base.data, { fcReadings: () => times.map(t => ({ ts: new Date(t), value: 8 })) }) });
        (autoSwgBench as any).settings = undefined;
        (autoSwgBench as any).rowCache.clear();
        const v = autoSwgBench.getSettings().variants.find(x => x.id === 'plain14')!;
        const row = (k: number, miss: number, replay?: boolean) => Object.assign({ t: times[k], id: v.id, v: v.version, horizon: 'next', mode: 'nowcast', t1: times[k - 1], f1: 9, test: 9 - miss, proj: 9, miss: miss,
            days: Math.round((times[k] - times[k - 1]) / DAY_MS * 100) / 100, gen: 20, cov: 1 }, replay ? { replay: true } : {});
        const rows = [row(1, -1), row(2, 0.2), row(3, -0.2), row(4, 6), row(5, 0.3), row(6, -0.3), row(4, 4, true)];
        // the return test re-timed by 29 s after it was scored (2026-12-05): its old row is left out, not counted as a second trip
        rows.push(Object.assign({}, row(4, 5.9), { t: times[4] + 29000 }));
        fs.writeFileSync(path.join(h.dataDir, 'autoSwgBenchScores.jsonl'), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        const b = autoSwgBench.scoreboard();
        expect(b.trips.map((g: any) => g.days)).toEqual([15]);
        const sv = b.variants.find((x: any) => x.id === v.id);
        expect(sv.trips.live).toMatchObject({ n: 1, nAll: 1, worst: 6 });
        expect(sv.trips.live.pairs.map((p: any) => p.t)).toEqual([times[4]]);
        expect(sv.trips.replay).toMatchObject({ n: 1, worst: 4 });
        // the headline figures still leave the trip (and the 25-day gap) out
        expect(sv.live.all.next.n).toBe(4);
        expect(sv.live.all.next.excluded.longGap).toBe(2);
        (autoSwgBench as any).settings = undefined;
    });
});
