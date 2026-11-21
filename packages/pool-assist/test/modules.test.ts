// The plugin's modules in the capability registry (src/modules.ts): what registers, which models are available from the sources a setup has, and
// the bench waiting (with the reason) while evaluator.bench is not available.
import { describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '../../../controller/plugins/Registry';
import { benchGate, MODULES, moduleList, registerModules } from '../src/modules';
import { autoSwgBench } from '../src/AutoSwgBench';
import { sourcesAvailable } from '../src/sources';
import { testHost } from './helpers/setup';

// A host whose registry is a real one, with njsPC's sources as given (id -> ready).
function hostWith(sources: { [id: string]: true | string }) {
    const r = new CapabilityRegistry(0);
    for (const id of Object.keys(sources)) r.provide('njsPC', { id: id, kind: id.split('.')[0] as any, version: '1.0', ready: () => sources[id], impl: new Proxy({}, { get: () => () => [] }) });
    const reg = {
        provide: (d: any) => { const e = r.provide('pool-assist', d); if (e) throw new Error(e); },
        withdraw: (id: string) => { r.withdraw('pool-assist', id); },
        get: (id: string, v: string) => r.get(id, v), status: (id: string) => r.status(id), list: () => r.list(), onChange: () => { }
    };
    testHost({ registry: reg as any });
    return r;
}
const ALL = { 'source.poolmath.log': true, 'source.chlorinator.log': true, 'source.location': true, 'source.weather.hours': true, 'source.salt.daily': true, 'source.pump.hours': true, 'source.waterTemp.hours': true } as any;

describe('the plugin modules', () => {
    it('every module registers, with an id of its kind', () => {
        const r = hostWith(ALL);
        expect(registerModules()).toEqual([]);
        for (const m of MODULES) { expect(r.status(m.id)!.owner).toBe('pool-assist'); expect(m.id.startsWith(m.kind + '.')).toBe(true); }
    });
    it('with every source, every model and the bench are available', () => {
        hostWith(ALL);
        registerModules();
        const st = moduleList().capabilities.filter(c => c.owner === 'pool-assist');
        expect(st.filter(c => !c.available).map(c => c.id)).toEqual([]);
        expect(benchGate()).toBe(true);
    });
    it('without weather the models stay available; without PoolMath none is, and the bench waits saying why', async () => {
        hostWith(Object.assign({}, ALL, { 'source.weather.hours': 'this build has no weather log' }));
        registerModules();
        expect(benchGate()).toBe(true);
        hostWith(Object.assign({}, ALL, { 'source.poolmath.log': 'no PoolMath share code and no archived tests' }));
        registerModules();
        const g = benchGate();
        expect(g).toMatch(/needs model.fc.bench: needs source.poolmath.log: no PoolMath share code/);
        autoSwgBench.gate = benchGate;
        try {
            await autoSwgBench.onCheck(Date.now());
            expect(autoSwgBench.runStatus().waiting).toBe(g);
            expect(autoSwgBench.runStatus().lastCheck).toBeUndefined();
        }
        finally { autoSwgBench.gate = undefined; }
    });
    it('a missing optional source reads as empty, and the inputs are still gathered', () => {
        hostWith(Object.assign({}, ALL, { 'source.weather.hours': 'no weather log', 'source.pump.hours': 'no pump log' }));
        registerModules();
        const now = Date.now();
        const inp = autoSwgBench.gatherInputs(now - 10 * 86400000, now);
        expect(Array.isArray(inp.rows)).toBe(true);
        expect(sourcesAvailable()).toMatchObject({ weather: false, pump: false, waterLog: true });
    });
    it('the forecast needs the location', () => {
        const r = hostWith(Object.assign({}, ALL, { 'source.location': 'no location in General settings' }));
        registerModules();
        expect(r.status('source.weather.forecast')!.reason).toBe('needs source.location: no location in General settings');
        expect(r.status('model.fc.bench')!.available).toBe(true);   // the forecast is optional for it
    });
});
