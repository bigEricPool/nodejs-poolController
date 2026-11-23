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

// SWG Assist's active model. SWG Assist is the controller (range control, the target, Away protection, the storm response, the run window, holds and
// apply); the active model is its estimator: the FC now and the burn every decision is made from. With an active model chosen (autoSwg.activeModel),
// each live check asks it to work those out now, as of the check, after SWG Assist has read the newest FC test (FC model contract 1.2, estimate).
// The model's numbers are used only when they started from that same test, came back within ESTIMATE_TIMEOUT_MS, are in range and, while the built-in
// calculation is still there, are not far from it (ESTIMATE_LIMITS). Otherwise the backup model (autoSwg.backupModel) is asked the same way, and
// without one, or when it fails too, the built-in calculation's numbers are used. Each check records which one drove it and why the others did not.
//
// A model is named 'model.fc.bench:variant', or 'model.fc.bench:variant@2' to pin it to a version: when the bench moves that variant on to a new
// version, the pinned one is not used (the next in line is) until you choose again.
import { capabilities, CapabilityRegistry } from './plugins/Registry';
import type { ControlInput, Estimate } from './plugins/HostApi';

export const ESTIMATOR_VERSION = '1.2';
export const ESTIMATE_TIMEOUT_MS = 60000;
export const ESTIMATE_READING_TOLERANCE_MS = 60000;
// How far a model's numbers may be from the built-in calculation's before they are taken as a fault and not used: FC now within fcPpm, the burn within
// the larger of burnPpm and burnShare of the built-in burn.
export const ESTIMATE_LIMITS = { fcPpm: 3, burnPpm: 1.5, burnShare: 1 };
const FC_RANGE = [0, 20], BURN_RANGE = [0, 10];
const MODEL_RE = /^model\.fc\.[a-zA-Z0-9.]+:[a-zA-Z0-9._-]+(@\d+)?$/;

export interface ModelRef { id: string; variant: string; version?: number; }
export function parseModelRef(s: string): ModelRef | undefined {
    if (typeof s !== 'string' || !MODEL_RE.test(s)) return undefined;
    const [idv, ver] = s.split('@');
    const [id, variant] = idv.split(':');
    return { id: id, variant: variant, version: ver ? parseInt(ver, 10) : undefined };
}
export function isModelRef(s: string): boolean { return typeof s === 'string' && MODEL_RE.test(s.trim()); }

// What the chain gave: the model whose numbers are used (with them), and why each one before it was not. `model` absent: the built-in calculation.
export interface EstimateChoice {
    model?: string; basis?: string; version?: number;
    input?: ControlInput; points?: { t: number; fc: number }[];
    skipped: { model: string; reason: string }[];
}
// The built-in calculation's numbers at this check, for the limits.
export interface BuiltInNumbers { lastFcMs: number; fcNow: number; burnPerDay: number; }

// One model's estimate as of asOf, or why it cannot be used. Never throws.
export async function fetchEstimate(model: string, asOf: number, b: BuiltInNumbers, reg: CapabilityRegistry = capabilities, timeoutMs: number = ESTIMATE_TIMEOUT_MS): Promise<{ input?: ControlInput; est?: Estimate; reason?: string }> {
    const m = parseModelRef(model);
    if (!m) return { reason: 'not a model.fc capability id with a model (model.fc.bench:variant)' };
    try {
        const st = reg.status(m.id);
        if (!st) return { reason: `${m.id} is not installed (its plugin is not loaded)` };
        if (!st.available) return { reason: `${m.id} is not available: ${st.reason || 'not ready'}` };
        const impl: any = reg.get(m.id, ESTIMATOR_VERSION);
        if (!impl || typeof impl.estimate !== 'function') return { reason: `${m.id} ${st.version} cannot work out an estimate now (${ESTIMATOR_VERSION} needed)` };
        let timer: any;
        const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); if (timer && timer.unref) timer.unref(); });
        const est: any = await Promise.race([Promise.resolve(impl.estimate(asOf, m.variant)), timeout]);
        clearTimeout(timer);
        if (est === 'timeout') return { reason: `it did not answer within ${Math.round(timeoutMs / 1000)} s` };
        if (!est) return { reason: 'it gave no estimate (or its call failed)' };
        if (typeof est.unavailable === 'string') return { reason: est.unavailable };
        if (typeof m.version === 'number' && est.version !== m.version) return { est: est, reason: `it is pinned to version ${m.version}, and the model is now at version ${est.version}` };
        const bad = checkEstimate(est, asOf, b);
        if (bad) return { est: est, reason: bad };
        return { est: est, input: est as ControlInput };
    }
    catch (err) { return { reason: `its estimate failed: ${err && err.message}` }; }
}

function checkEstimate(i: any, asOf: number, b: BuiltInNumbers): string | undefined {
    const num = (x: any) => typeof x === 'number' && isFinite(x);
    if (!i || !num(i.run) || !i.fromReading || !num(i.fromReading.t) || !num(i.fromReading.fc) || !num(i.fcNow) || !num(i.burnPerDay)) return 'its estimate is incomplete';
    if (Math.abs(i.run - asOf) > ESTIMATE_TIMEOUT_MS + ESTIMATE_READING_TOLERANCE_MS) return `its run (${new Date(i.run).toISOString()}) is not of this check`;
    if (Math.abs(i.fromReading.t - b.lastFcMs) > ESTIMATE_READING_TOLERANCE_MS)
        return `it started from the test of ${new Date(i.fromReading.t).toISOString()}, not the newest one (${new Date(b.lastFcMs).toISOString()})`;
    if (i.fcNow < FC_RANGE[0] || i.fcNow > FC_RANGE[1]) return `its FC now (${i.fcNow}) is outside ${FC_RANGE[0]} to ${FC_RANGE[1]} ppm`;
    if (i.burnPerDay < BURN_RANGE[0] || i.burnPerDay > BURN_RANGE[1]) return `its burn (${i.burnPerDay} ppm/day) is outside ${BURN_RANGE[0]} to ${BURN_RANGE[1]}`;
    if (num(b.fcNow) && Math.abs(i.fcNow - b.fcNow) > ESTIMATE_LIMITS.fcPpm)
        return `its FC now (${i.fcNow.toFixed(2)}) is more than ${ESTIMATE_LIMITS.fcPpm} ppm from the built-in calculation's (${b.fcNow.toFixed(2)})`;
    const burnLimit = Math.max(ESTIMATE_LIMITS.burnPpm, ESTIMATE_LIMITS.burnShare * Math.abs(b.burnPerDay));
    if (num(b.burnPerDay) && Math.abs(i.burnPerDay - b.burnPerDay) > burnLimit)
        return `its burn (${i.burnPerDay.toFixed(2)} ppm/day) is more than ${burnLimit.toFixed(2)} from the built-in calculation's (${b.burnPerDay.toFixed(2)})`;
    return undefined;
}

// The active model, then the backup model, each asked in turn; the first whose numbers can be used drives the check. Never throws.
export async function chooseEstimate(models: string[], asOf: number, b: BuiltInNumbers, reg: CapabilityRegistry = capabilities, timeoutMs: number = ESTIMATE_TIMEOUT_MS): Promise<EstimateChoice> {
    const skipped: { model: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const model of models) {
        if (!model || seen.has(model)) continue;
        seen.add(model);
        const r = await fetchEstimate(model, asOf, b, reg, timeoutMs);
        if (r.input && r.est) return { model: model, basis: r.input.basis, version: r.est.version, input: r.input, points: r.est.points, skipped: skipped };
        skipped.push({ model: model, reason: r.reason || 'it could not be used' });
    }
    return { skipped: skipped };
}

// The Water panel's FC line with each apply an active model drove drawn as that model's run instead of the built-in calculation's: the built-in
// points of that apply's run (`run` = the apply's time) are dropped, and the model's run that drove it (outputs.control.run) is put in from its test
// up to the next apply (or now), under the same run id. Applies the built-in calculation drove keep their points. Never throws.
export function withModelRuns<P extends { t: number; fc: number; kind: string; run: number }>(points: P[], records: any[], now: number, reg: CapabilityRegistry = capabilities): P[] {
    try {
        const applies = records.filter(r => r && r.source === 'auto' && typeof r.appliedAt === 'string').map(r => new Date(r.appliedAt).getTime()).filter(t => isFinite(t)).sort((a, b) => a - b);
        const from = points.length ? points.reduce((m, p) => Math.min(m, p.t), Infinity) : now;
        const driven = records.filter(r => r && r.source === 'auto' && r.drivenBy && typeof r.appliedAt === 'string' && r.outputs && r.outputs.control && r.outputs.control.run
            && new Date(r.appliedAt).getTime() >= from - 86400000);
        if (!driven.length) return points;
        const replaced = new Set<number>();
        const added: P[] = [];
        for (const d of driven) {
            const m = parseModelRef(d.drivenBy);
            if (!m) continue;
            const impl: any = reg.get(m.id, '1.0');
            if (!impl || typeof impl.runs !== 'function') continue;
            const id = new Date(d.appliedAt).getTime(), runT = new Date(d.outputs.control.run).getTime();
            const runs: any[] = impl.runs(runT - 60000, runT + 60000, m.variant) || [];
            const r = runs.sort((a, b) => Math.abs(a.run - runT) - Math.abs(b.run - runT))[0];
            if (!r || !Array.isArray(r.points)) continue;
            const next = applies.find(t => t > id);
            const end = Math.min(typeof next === 'number' ? next : now, now);
            replaced.add(id);
            for (const p of r.points) if (p.t <= end && typeof p.fc === 'number') added.push({ t: p.t, fc: Math.round(p.fc * 100) / 100, kind: 'hourly', run: id } as any);
        }
        if (!replaced.size) return points;
        return points.filter(p => !replaced.has(p.run)).concat(added).sort((a, b) => a.t - b.t);
    }
    catch (err) { return points; }
}
