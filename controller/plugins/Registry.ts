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

// The capability registry (upstream-drafts/pool-assist-plugin-design.md section 14): sources, models, evaluators, controllers and outputs say what
// they provide and what they need, and a capability is available only when it is ready itself and everything it needs is available. The inputs a
// setup has decide which models are available.
//
// One registry for the whole process, owned by njsPC, not by a plugin host: njsPC's own sources and every plugin register here, so that a model in
// one bundle can later use a source in another (design option 2) without changing the contract.
//
// Versions are per capability, major.minor: a need is met by a provider with the same major and the same or a higher minor.

export type CapabilityKind = 'source' | 'model' | 'evaluator' | 'controller' | 'output';
export interface CapabilityNeed { id: string; version: string; optional?: boolean; }
export interface CapabilityDecl<T = any> {
    id: string;                      // e.g. 'source.weather.hours', 'model.fc.bench'
    kind: CapabilityKind;
    version: string;                 // major.minor
    label?: string;
    needs?: CapabilityNeed[];
    // true when this capability can work on this setup, or the reason it cannot (no share code, no chlorinator...). Called at each query.
    ready?(): true | string;
    impl: T;
}
export interface CapabilityNeedStatus { id: string; version: string; optional: boolean; met: boolean; provider?: string; reason?: string; }
export interface CapabilityStatus {
    id: string; kind: CapabilityKind; version: string; owner: string; label?: string;
    available: boolean; reason?: string; needs: CapabilityNeedStatus[];
}

interface Entry { owner: string; decl: CapabilityDecl; }

export function versionMeets(have: string, want: string): boolean {
    const h = String(have || '').split('.').map(Number), w = String(want || '').split('.').map(Number);
    return h.length >= 2 && w.length >= 2 && h.every(isFinite) && w.every(isFinite) && h[0] === w[0] && h[1] >= w[1];
}
const ID_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+){1,4}$/;
const KINDS: CapabilityKind[] = ['source', 'model', 'evaluator', 'controller', 'output'];

// How long an answer is kept: a model reads its sources many times in one job, and readiness changes only with the setup (a share code, a
// chlorinator), so an answer up to this old is good enough. Cleared at every provide or withdraw.
export const STATUS_TTL_MS = 2000;

export class CapabilityRegistry {
    private entries = new Map<string, Entry>();
    private listeners = new Set<() => void>();
    private cache = new Map<string, { at: number; st: CapabilityStatus }>();
    constructor(private ttlMs: number = STATUS_TTL_MS) { }

    // Registers a capability. The same owner may replace its own; another owner's id is refused (the first one stays). Returns an error or undefined.
    public provide(owner: string, decl: CapabilityDecl): string | undefined {
        if (!decl || typeof decl.id !== 'string' || !ID_RE.test(decl.id)) return `not a capability id: ${decl && decl.id}`;
        if (KINDS.indexOf(decl.kind) < 0) return `${decl.id}: not a capability kind: ${decl.kind}`;
        if (!/^\d+\.\d+$/.test(String(decl.version))) return `${decl.id}: the version must be major.minor`;
        if (!decl.id.startsWith(decl.kind + '.')) return `${decl.id}: the id must start with its kind (${decl.kind}.)`;
        const had = this.entries.get(decl.id);
        if (had && had.owner !== owner) return `${decl.id} is already provided by ${had.owner}`;
        const needs = (decl.needs || []).filter(n => n && typeof n.id === 'string' && /^\d+\.\d+$/.test(String(n.version)))
            .map(n => ({ id: n.id, version: String(n.version), optional: !!n.optional }));
        this.entries.set(decl.id, { owner: owner, decl: Object.assign({}, decl, { needs: needs }) });
        this.changed();
        return undefined;
    }
    // Takes back one capability of an owner, or all of them (a plugin stopping).
    public withdraw(owner: string, id?: string): number {
        let n = 0;
        for (const [k, e] of Array.from(this.entries)) if (e.owner === owner && (!id || k === id)) { this.entries.delete(k); n++; }
        if (n) this.changed();
        return n;
    }
    // The implementation of an available capability whose version meets `version`, else undefined.
    public get<T = any>(id: string, version: string): T | undefined {
        const e = this.entries.get(id);
        if (!e || !versionMeets(e.decl.version, version)) return undefined;
        return this.cached(id).available ? e.decl.impl as T : undefined;
    }
    public status(id: string): CapabilityStatus | undefined { return this.entries.has(id) ? this.cached(id) : undefined; }
    public list(): CapabilityStatus[] {
        const ids = Array.from(this.entries.keys()).sort((a, b) => KINDS.indexOf(a.split('.')[0] as any) - KINDS.indexOf(b.split('.')[0] as any) || a.localeCompare(b));
        return ids.map(id => this.cached(id));
    }
    public onChange(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
    public owners(): string[] { return Array.from(new Set(Array.from(this.entries.values()).map(e => e.owner))); }

    private cached(id: string): CapabilityStatus {
        const now = Date.now(), c = this.cache.get(id);
        if (c && now - c.at < this.ttlMs) return c.st;
        const st = this.check(id, new Set());
        if (this.ttlMs > 0) this.cache.set(id, { at: now, st: st });
        return st;
    }
    private changed() {
        this.cache.clear(); for (const fn of Array.from(this.listeners)) { try { fn(); } catch (err) { /* a listener's problem */ } } }
    // Whether a capability is available: its own ready(), then each need (a cycle is a missing need).
    private check(id: string, seen: Set<string>): CapabilityStatus {
        const e = this.entries.get(id) as Entry;
        const d = e.decl;
        const st: CapabilityStatus = { id: id, kind: d.kind, version: d.version, owner: e.owner, label: d.label, available: true, needs: [] };
        let own: true | string = true;
        try { own = typeof d.ready === 'function' ? d.ready() : true; } catch (err) { own = `its readiness check failed: ${err && err.message}`; }
        if (own !== true) { st.available = false; st.reason = typeof own === 'string' && own ? own : 'not ready'; }
        seen.add(id);
        for (const n of d.needs || []) {
            const ns: CapabilityNeedStatus = { id: n.id, version: n.version, optional: !!n.optional, met: false };
            const p = this.entries.get(n.id);
            if (!p) ns.reason = 'not installed';
            else if (!versionMeets(p.decl.version, n.version)) ns.reason = `${p.owner} provides ${p.decl.version}, ${n.version} needed`;
            else if (seen.has(n.id)) ns.reason = 'needs itself (a cycle)';
            else {
                const ps = this.check(n.id, new Set(seen));
                ns.provider = p.owner;
                if (ps.available) ns.met = true; else ns.reason = ps.reason || 'not available';
            }
            st.needs.push(ns);
            if (!ns.met && !ns.optional && st.available) { st.available = false; st.reason = `needs ${n.id}: ${ns.reason}`; }
        }
        return st;
    }
}

export const capabilities = new CapabilityRegistry();
