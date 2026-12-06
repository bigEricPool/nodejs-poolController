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
// Level readings depend on the equipment that is running: a pump draws the surface down at the skimmer and a diverted valve (solar, a water
// feature) holds water in the plumbing. So each reading carries the equipment signature at that moment: each pump's relay outputs (or on/off
// for a pump without relays; the speed itself is left out), each valve's position and any extra circuits chosen in the settings.
//
// After a change the water needs time to settle, so a reading only counts once the signature has held for the settle time. Where the
// signature changes, the settled level just before is compared with the settled level just after: that is the step the change makes
// (a transition). The median step between the reference signature and each other one gives that signature's offset, so any settled reading can
// be brought to the reference: corrected = level - offset. Pure functions only.

export interface EquipmentSnapshot {
    pumps: { id: number, relay?: number, isOn?: boolean }[];
    valves: { id: number, isDiverted?: boolean }[];
    circuits?: { id: number, isOn?: boolean }[];
}
// e.g. 'p1r1 v1d0 v2d0' (pump 1 on relay output 1, valves 1 and 2 not diverted). A pump without relays shows 'p1on' or 'p1off'.
export function signatureOf(s: EquipmentSnapshot): string {
    const parts: string[] = [];
    const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
    for (const p of (s.pumps || []).slice().sort(byId)) {
        if (typeof p.relay === 'number' && isFinite(p.relay)) parts.push(`p${p.id}r${p.relay}`);
        else parts.push(`p${p.id}${p.isOn ? 'on' : 'off'}`);
    }
    for (const v of (s.valves || []).slice().sort(byId)) parts.push(`v${v.id}d${v.isDiverted ? 1 : 0}`);
    for (const c of (s.circuits || []).slice().sort(byId)) parts.push(`c${c.id}${c.isOn ? 'on' : 'off'}`);
    return parts.join(' ');
}

export function median(a: number[]): number {
    if (!a || !a.length) return undefined;
    const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// One level reading as logged: t (ms), mm (level against the mark, + above), sig, since (when sig began, ms).
export interface LevelReading { t: number; mm: number; sig: string; since: number; }
export const isSettled = (r: LevelReading, settleMs: number) => r.t - r.since >= settleMs;

export interface Transition { t: number; from: string; to: string; deltaMm: number; nBefore: number; nAfter: number; }
export interface TransitionOptions { settleMs: number; windowMs: number; minReadings: number; maxGapMs: number; }

// The steps at each signature change in `readings` (oldest first). Before: the settled readings of the old signature in the window ending
// at the change. After: the settled readings of the new signature in the window starting when it settled. A change whose new signature did
// not hold long enough, or that followed a gap in the readings, gives no step.
export function transitions(readings: LevelReading[], o: TransitionOptions): Transition[] {
    const out: Transition[] = [];
    const groups: { sig: string, since: number, rs: LevelReading[] }[] = [];
    for (const r of readings) {
        const g = groups[groups.length - 1];
        if (g && g.sig === r.sig && g.since === r.since) g.rs.push(r);
        else groups.push({ sig: r.sig, since: r.since, rs: [r] });
    }
    for (let i = 1; i < groups.length; i++) {
        const a = groups[i - 1], b = groups[i];
        if (a.sig === b.sig) continue;
        const lastA = a.rs[a.rs.length - 1];
        if (b.since - lastA.t > o.maxGapMs) continue;
        const before = a.rs.filter(r => isSettled(r, o.settleMs) && r.t >= b.since - o.windowMs).map(r => r.mm);
        const settledAt = b.since + o.settleMs;
        const after = b.rs.filter(r => r.t >= settledAt && r.t <= settledAt + o.windowMs).map(r => r.mm);
        if (before.length < o.minReadings || after.length < o.minReadings) continue;
        out.push({ t: b.since, from: a.sig, to: b.sig, deltaMm: Math.round((median(after) - median(before)) * 10) / 10, nBefore: before.length, nAfter: after.length });
    }
    return out;
}

export interface Offset { offsetMm: number; n: number; via?: string; }
// Each signature's offset from `ref` (level in that signature minus level in ref), from the steps. A signature never seen next to ref is
// reached through one that was (via), when that one has steps to both.
export function offsets(steps: Transition[], ref: string): { [sig: string]: Offset } {
    const pair = new Map<string, number[]>();      // 'a|b' -> steps from a to b (level b - level a)
    const add = (a: string, b: string, d: number) => { const k = `${a}|${b}`; if (!pair.has(k)) pair.set(k, []); pair.get(k).push(d); };
    for (const s of steps) { add(s.from, s.to, s.deltaMm); add(s.to, s.from, -s.deltaMm); }
    const out: { [sig: string]: Offset } = {};
    // '' is a real signature (a system with no pumps or valves); only a missing reference gives nothing.
    if (typeof ref !== 'string') return out;
    out[ref] = { offsetMm: 0, n: 0 };
    // Breadth first from ref, so the shortest chain of steps gives each offset.
    let frontier = [ref];
    while (frontier.length) {
        const next: string[] = [];
        for (const a of frontier) {
            for (const [k, ds] of pair) {
                const [x, y] = k.split('|');
                if (x !== a || out[y]) continue;
                out[y] = { offsetMm: Math.round((out[a].offsetMm + median(ds)) * 10) / 10, n: ds.length, via: a === ref ? undefined : a };
                next.push(y);
            }
        }
        frontier = next;
    }
    return out;
}
// The most common signature among the readings, the default reference.
export function commonSignature(readings: LevelReading[]): string {
    const n = new Map<string, number>();
    for (const r of readings) n.set(r.sig, (n.get(r.sig) || 0) + 1);
    let best: string, bn = 0;
    for (const [s, c] of n) if (c > bn) { best = s; bn = c; }
    return best;
}

// A scheduled reading: several settled readings in one signature, summarised.
export interface LevelSession { t: number; sig: string; n: number; mm: number; minMm: number; maxMm: number; offsetMm?: number; refMm?: number; ref?: string; }
export function summarizeSession(t: number, sig: string, mms: number[], off?: Offset, ref?: string): LevelSession {
    const m = median(mms);
    const s: LevelSession = { t: t, sig: sig, n: mms.length, mm: Math.round(m * 10) / 10, minMm: Math.min(...mms), maxMm: Math.max(...mms) };
    if (ref) s.ref = ref;
    if (off) { s.offsetMm = off.offsetMm; s.refMm = Math.round((m - off.offsetMm) * 10) / 10; }
    return s;
}

// The times of day (local 'HH:MM') in a schedule, as minutes since midnight; bad entries are left out.
export function parseTimes(times: string[]): number[] {
    const out: number[] = [];
    for (const s of times || []) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
        if (!m) continue;
        const h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
        if (h < 24 && mi < 60) out.push(h * 60 + mi);
    }
    return Array.from(new Set(out)).sort((a, b) => a - b);
}
// The next scheduled time after `now` (ms), in local time.
export function nextScheduled(now: number, minutes: number[]): number {
    if (!minutes.length) return undefined;
    const d = new Date(now);
    for (let day = 0; day < 2; day++) {
        for (const m of minutes) {
            const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + day, Math.floor(m / 60), m % 60, 0, 0).getTime();
            if (c > now) return c;
        }
    }
    return undefined;
}
