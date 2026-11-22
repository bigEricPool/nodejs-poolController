// Each model's one-character tag (2026-11-22): a, b, ... in list order, kept once given, never given twice; an edit keeps it and is not a new
// version for it; a stored tag is read back.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import * as fs from 'fs';
import * as path from 'path';
import { autoSwgBench, normalizeVariant } from '../src/AutoSwgBench';
import { testHost } from './helpers/setup';
import { fcLineName } from '../src/AutoSwgBenchHistorySource';
import { assignTags, BenchVariant, DEFAULT_VARIANTS, shortNameOf, VARIANT_TAGS } from '../src/AutoSwgBenchModel';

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
            'live': 'SWG Assist', 'plain14': '14-day avg', 'live-dil': 'SWG Assist +water', 'plain14-dil': '14-day avg +water',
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
        expect(fcLineName({ id: 'x', version: 1, kind: 'plain', windowDays: 7 })).toBe('Bench FC 7-day avg');
    });
});
