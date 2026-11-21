// The capability registry (controller/plugins/Registry.ts) and how the plugin host gives it to a plugin: versions per capability, needs and
// optional needs, readiness, cycles, one owner per id, and everything a plugin provided withdrawn (and its functions dead) once it stops.
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CapabilityRegistry, versionMeets } from '../../controller/plugins/Registry';
import { PluginHost } from '../../controller/plugins/PluginHost';
import type { PluginModule } from '../../controller/plugins/HostApi';
const express = require('express');

describe('capability versions', () => {
    it('the same major and the same or a higher minor meet a need', () => {
        expect(versionMeets('1.0', '1.0')).toBe(true);
        expect(versionMeets('1.3', '1.1')).toBe(true);
        expect(versionMeets('1.0', '1.1')).toBe(false);
        expect(versionMeets('2.0', '1.0')).toBe(false);
        expect(versionMeets('x', '1.0')).toBe(false);
    });
});

describe('the capability registry', () => {
    it('a model is available only when its required sources are, and says why not', () => {
        const r = new CapabilityRegistry(0);
        let share = false;
        r.provide('njsPC', { id: 'source.poolmath.log', kind: 'source', version: '1.0', ready: () => share ? true : 'no share code', impl: { n: () => 3 } });
        r.provide('p', { id: 'model.fc.x', kind: 'model', version: '1.0', needs: [{ id: 'source.poolmath.log', version: '1.0' }, { id: 'source.weather.hours', version: '1.0', optional: true }], impl: { a: 1 } });
        expect(r.status('model.fc.x')).toMatchObject({ available: false, reason: 'needs source.poolmath.log: no share code' });
        expect(r.get('model.fc.x', '1.0')).toBeUndefined();
        share = true;
        const st = r.status('model.fc.x')!;
        expect(st.available).toBe(true);
        expect(st.needs).toEqual([
            { id: 'source.poolmath.log', version: '1.0', optional: false, met: true, provider: 'njsPC' },
            { id: 'source.weather.hours', version: '1.0', optional: true, met: false, reason: 'not installed' }
        ]);
        expect(r.get('model.fc.x', '1.0')).toEqual({ a: 1 });
        expect(r.get('model.fc.x', '1.1')).toBeUndefined();
    });
    it('a need on a too old version, a cycle and a throwing readiness check are not met', () => {
        const r = new CapabilityRegistry(0);
        r.provide('a', { id: 'source.s', kind: 'source', version: '1.0', impl: {} });
        r.provide('a', { id: 'model.m', kind: 'model', version: '1.0', needs: [{ id: 'source.s', version: '1.2' }], impl: {} });
        expect(r.status('model.m')!.reason).toBe('needs source.s: a provides 1.0, 1.2 needed');
        r.provide('a', { id: 'model.c1', kind: 'model', version: '1.0', needs: [{ id: 'model.c2', version: '1.0' }], impl: {} });
        r.provide('a', { id: 'model.c2', kind: 'model', version: '1.0', needs: [{ id: 'model.c1', version: '1.0' }], impl: {} });
        expect(r.status('model.c1')!.available).toBe(false);
        r.provide('a', { id: 'source.bad', kind: 'source', version: '1.0', ready: () => { throw new Error('x'); }, impl: {} });
        expect(r.status('source.bad')!.reason).toMatch(/readiness check failed: x/);
    });
    it('one owner per id; bad declarations are refused; withdraw takes an owner\'s back and tells listeners', () => {
        const r = new CapabilityRegistry(0);
        let changes = 0;
        r.onChange(() => { changes++; });
        expect(r.provide('a', { id: 'source.s', kind: 'source', version: '1.0', impl: {} })).toBeUndefined();
        expect(r.provide('b', { id: 'source.s', kind: 'source', version: '1.1', impl: {} })).toMatch(/already provided by a/);
        expect(r.provide('a', { id: 'source.s', kind: 'source', version: '1.1', impl: {} })).toBeUndefined();   // its own: replaced
        expect(r.provide('a', { id: 'model.s', kind: 'source', version: '1.0', impl: {} })).toMatch(/must start with its kind/);
        expect(r.provide('a', { id: 'Bad id', kind: 'source', version: '1.0', impl: {} })).toMatch(/not a capability id/);
        expect(r.provide('a', { id: 'source.v', kind: 'source', version: '1', impl: {} })).toMatch(/major.minor/);
        r.provide('b', { id: 'model.b', kind: 'model', version: '1.0', impl: {} });
        expect(r.list().map(s => s.id)).toEqual(['source.s', 'model.b']);
        expect(r.withdraw('a')).toBe(1);
        expect(r.list().map(s => s.id)).toEqual(['model.b']);
        expect(changes).toBe(4);
    });
});

describe("the registry's answers, kept a moment", () => {
    it('a readiness change shows after the time to keep it, or at once after a provide', () => {
        const r = new CapabilityRegistry(60000);
        let ok = false, calls = 0;
        r.provide('a', { id: 'source.s', kind: 'source', version: '1.0', ready: () => { calls++; return ok ? true : 'not yet'; }, impl: {} });
        expect(r.get('source.s', '1.0')).toBeUndefined();
        ok = true;
        for (let i = 0; i < 100; i++) expect(r.get('source.s', '1.0')).toBeUndefined();
        expect(calls).toBe(1);
        r.provide('a', { id: 'source.t', kind: 'source', version: '1.0', impl: {} });
        expect(r.get('source.s', '1.0')).toEqual({});
    });
});

describe('the registry through the plugin host', () => {
    it('a plugin provides, others call its functions through the guards, and all of it goes when it stops', async () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-host-'));
        const logs: string[] = [];
        const registry = new CapabilityRegistry(0);
        registry.provide('njsPC', { id: 'source.poolmath.log', kind: 'source', version: '1.0', impl: { n: () => 3 } });
        const host = new PluginHost({
            name: 'pool-assist', baseDir: path.join(base, 'plugins'), dataDir: path.join(base, 'data'),
            logger: { error: m => logs.push(m), warn: m => logs.push(m), info: () => { }, verbose: () => { }, debug: () => { } },
            hostVersion: 'test', settings: () => ({}), njs: () => ({ config: {} as any, data: {} as any, shared: {} as any }),
            advice: { get: () => undefined, set: () => { } }, historyRegistry: () => undefined, newRouter: () => express.Router(),
            registry: registry, timeouts: { startMs: 300, stopMs: 300 }
        });
        let changes = 0, readSource: any;
        const mod: PluginModule = {
            manifest: { name: 'pool-assist', version: '1.0.0', apiVersion: '1.2' },
            start: async api => {
                api.registry.provide({ id: 'model.fc.t', kind: 'model', version: '1.0', needs: [{ id: 'source.poolmath.log', version: '1.0' }], impl: { ok: () => 7, boom: () => { throw new Error('boom'); } } });
                expect(() => api.registry.provide({ id: 'source.poolmath.log', kind: 'source', version: '1.0', impl: {} })).toThrow(/already provided by njsPC/);
                readSource = api.registry.get('source.poolmath.log', '1.0');
                api.registry.onChange(() => { changes++; });
            },
            stop: async () => { }, status: () => ({})
        };
        await host.startModule(mod, 'test');
        expect(readSource.n()).toBe(3);
        const m = registry.get('model.fc.t', '1.0');
        expect(m.ok()).toBe(7);
        expect(m.boom()).toBeUndefined();                    // caught and counted as the plugin's failure
        expect(logs.some(l => /model.fc.t.boom: boom/.test(l))).toBe(true);
        expect(registry.status('model.fc.t')!.owner).toBe('pool-assist');
        await host.unload('test');
        expect(registry.status('model.fc.t')).toBeUndefined();
        expect(m.ok()).toBeUndefined();                      // a stopped plugin's functions are dead
        const before = changes;
        registry.provide('njsPC', { id: 'source.other', kind: 'source', version: '1.0', impl: {} });
        expect(changes).toBe(before);                        // its listener went with it
        fs.rmSync(base, { recursive: true, force: true });
    });
});
