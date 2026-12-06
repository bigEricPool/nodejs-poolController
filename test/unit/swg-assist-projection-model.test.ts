// SWG Assist's projection log is the line of whatever drove each run (AutoSwgProjection.ts drivenOf, modelPoints): for a run an active model drove,
// the points come from that model (FC model contract 1.3, lineAt) and its `after` from the apply record; a point the model cannot give now is left out
// (asked again later) and never filled in with the built-in calculation's.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger/Logger', () => ({ logger: { error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {} } }));

import { drivenOf, modelPoints, projectionLog, ProjectionPoint } from '../../controller/AutoSwgProjection';
import { CapabilityRegistry } from '../../controller/plugins/Registry';

const H = 3600000, T0 = Date.UTC(2026, 10, 20, 15);
const record = (o: any = {}) => Object.assign({
    source: 'auto', appliedAt: new Date(T0).toISOString(), drivenBy: 'model.fc.bench:sun-cya-30',
    outputs: { projectedCurrentFc: 7.84, mostRecentFc: { ts: new Date(T0 - 5 * H).toISOString(), value: 8.5 }, control: { model: 'model.fc.bench:sun-cya-30', version: 3, run: new Date(T0 - 30000).toISOString() } }
}, o);
const reg = (lineAt: (...a: any[]) => any) => {
    const r = new CapabilityRegistry(0);
    r.provide('pool-assist', { id: 'model.fc.bench', kind: 'model', version: '1.3', ready: () => true, impl: { lineAt: lineAt } });
    return r;
};
const capture = () => {
    const added: ProjectionPoint[] = [];
    const spy = vi.spyOn(projectionLog, 'add').mockImplementation((l: ProjectionPoint[]) => { added.push(...l); });
    return { added, done: () => spy.mockRestore() };
};
const stamp = (p: ProjectionPoint) => Object.assign(p, { v: 1 });
const afterOf = (r: any, fc: number): ProjectionPoint => ({ t: new Date(r.appliedAt).getTime(), fc: fc, kind: 'after', run: new Date(r.appliedAt).getTime() });

describe('the runs a model drove, in the projection log', () => {
    it('which model drove a run, from its record', () => {
        expect(drivenOf(record())).toEqual({ id: 'model.fc.bench', variant: 'sun-cya-30', version: 3, run: T0 - 30000 });
        expect(drivenOf(record({ drivenBy: undefined }))).toBeUndefined();
        expect(drivenOf(record({ outputs: { projectedCurrentFc: 8 } }))).toBeUndefined();
    });
    it("the model's line at each point, one call per run; the after from the record; a reading a minute before the test", async () => {
        const r = record();
        let asked: any[] = [];
        const c = capture();
        try {
            const n = await modelPoints([
                { kind: 'after', t: T0, run: T0, record: r, runRecord: r },
                { kind: 'hourly', t: T0 + H, run: T0, runRecord: r },
                { kind: 'reading', t: T0 + 20 * H, run: T0, runRecord: r },
                { kind: 'hourly', t: T0 + 30 * H, run: T0, runRecord: r },
            ], stamp, afterOf, reg(async (v: string, ver: number, run: number, times: number[]) => { asked.push([v, ver, run, times]); return [{ t: T0 + H, fc: 7.7 }, { t: T0 + 20 * H - 60000, fc: 7.012 }]; }));
            expect(asked).toEqual([['sun-cya-30', 3, T0 - 30000, [T0 + H, T0 + 20 * H - 60000, T0 + 30 * H]]]);
            expect(n).toBe(3);
            expect(c.added.map(p => [p.kind, p.t, p.fc, p.run, p.v])).toEqual([['after', T0, 7.84, T0, 1], ['hourly', T0 + H, 7.7, T0, 1], ['reading', T0 + 20 * H, 7.01, T0, 1]]);
        }
        finally { c.done(); }
    });
    it('without the model (its plugin not loaded, or it says it cannot) nothing but the after is added', async () => {
        const r = record();
        for (const rg of [new CapabilityRegistry(0), reg(async () => ({ unavailable: 'no fit' }))]) {
            const c = capture();
            try {
                const n = await modelPoints([{ kind: 'after', t: T0, run: T0, record: r, runRecord: r }, { kind: 'hourly', t: T0 + H, run: T0, runRecord: r }], stamp, afterOf, rg);
                expect(n).toBe(1);
                expect(c.added.map(p => p.kind)).toEqual(['after']);
            }
            finally { c.done(); }
        }
    });
});
