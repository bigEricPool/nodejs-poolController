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

// SWG Assist's shadow model (upstream-drafts/pool-assist-plugin-design.md section 15, shadow only). When a model is chosen (autoSwg.shadowModel),
// each check also works out the % range control would have set with that model's FC now and burn in place of the built-in ones, and records it
// beside the % applied. The shadow never sets anything: the applied % is worked out exactly as before, and nothing here can change it.
//
// The model's control input is read from the capability registry (model.fc.* 1.1, controlInput). It is used only when it started from the same FC
// reading the built-in calculation uses, is under SHADOW_MAX_AGE_MS old, and its numbers are in range; otherwise the record says why not.
import * as fs from 'fs';
import * as path from 'path';
import { capabilities, CapabilityRegistry } from './plugins/Registry';
import type { ControlInput } from './plugins/HostApi';
export type { ControlInput };

export interface ShadowFetch { model: string; input?: ControlInput; fallback?: string; callMs?: number; }
export interface ShadowResult {
    model: string; at: string;
    pct?: number;                        // the % range control would have set with the model's numbers (rounded like the applied one)
    appliedPct?: number;                 // the % worked out by the built-in projection
    mode?: string; appliedMode?: string;
    fcNow?: number; burnPerDay?: number; maintenancePct?: number;
    builtInFcNow?: number; builtInBurnPerDay?: number;
    run?: string; fromReadingAt?: string; basis?: string;
    fallback?: string;                   // why the model's numbers were not used
    drivenBy?: string;                   // the active model whose numbers set the applied % (absent: the built-in calculation)
}

export const SHADOW_MAX_AGE_MS = 2 * 3600000;
export const SHADOW_CALL_MS = 250;
export const SHADOW_READING_TOLERANCE_MS = 60000;
export const SHADOW_MODEL_VERSION = '1.1';
const FC_RANGE = [0, 20], BURN_RANGE = [0, 10];

// 'model.fc.bench' or 'model.fc.bench:variantId'; '' (or anything not a model.fc id) is off.
export function parseShadowModel(s: string): { id: string; variant?: string } | undefined {
    if (typeof s !== 'string' || !s) return undefined;
    const [id, variant] = s.split(':');
    if (!/^model\.fc\.[a-zA-Z0-9.]+$/.test(id)) return undefined;
    return { id: id, variant: variant || undefined };
}

// The chosen model's control input as of `asOf`, or the reason there is none. Never throws.
export function fetchShadowInput(model: string, asOf: number, reg: CapabilityRegistry = capabilities, clock: () => number = Date.now): ShadowFetch {
    const m = parseShadowModel(model);
    if (!m) return { model: model, fallback: 'not a model.fc capability id' };
    try {
        const st = reg.status(m.id);
        if (!st) return { model: model, fallback: `${m.id} is not installed (its plugin is not loaded)` };
        if (!st.available) return { model: model, fallback: `${m.id} is not available: ${st.reason || 'not ready'}` };
        const impl: any = reg.get(m.id, SHADOW_MODEL_VERSION);
        if (!impl || typeof impl.controlInput !== 'function') return { model: model, fallback: `${m.id} ${st.version} gives no control input (${SHADOW_MODEL_VERSION} needed)` };
        const t0 = clock();
        const input = impl.controlInput(asOf, m.variant);
        const callMs = clock() - t0;
        if (callMs > SHADOW_CALL_MS) return { model: model, callMs: callMs, fallback: `its control input took ${callMs} ms (over ${SHADOW_CALL_MS} ms), so it was not used` };
        if (!input) return { model: model, callMs: callMs, fallback: 'it has no control input yet (or its call failed)' };
        const bad = checkInput(input, asOf);
        if (bad) return { model: model, callMs: callMs, fallback: bad };
        return { model: model, callMs: callMs, input: input };
    }
    catch (err) { return { model: model, fallback: `its control input failed: ${err && err.message}` }; }
}

function checkInput(i: any, asOf: number): string | undefined {
    const num = (x: any) => typeof x === 'number' && isFinite(x);
    if (!i || !num(i.run) || !i.fromReading || !num(i.fromReading.t) || !num(i.fromReading.fc) || !num(i.fcNow) || !num(i.burnPerDay)) return 'its control input is incomplete';
    const age = asOf - i.run;
    if (age > SHADOW_MAX_AGE_MS) return `its control input is ${(age / 3600000).toFixed(1)} hours old (over ${SHADOW_MAX_AGE_MS / 3600000})`;
    if (age < -SHADOW_READING_TOLERANCE_MS) return 'its control input is dated after the check';
    if (i.fcNow < FC_RANGE[0] || i.fcNow > FC_RANGE[1]) return `its FC now (${i.fcNow}) is outside ${FC_RANGE[0]} to ${FC_RANGE[1]} ppm`;
    if (i.burnPerDay < BURN_RANGE[0] || i.burnPerDay > BURN_RANGE[1]) return `its burn (${i.burnPerDay} ppm/day) is outside ${BURN_RANGE[0]} to ${BURN_RANGE[1]}`;
    return undefined;
}

// Whether the input started from the FC reading the built-in calculation uses.
export function sameReading(input: ControlInput, lastFcMs: number): string | undefined {
    return Math.abs(input.fromReading.t - lastFcMs) <= SHADOW_READING_TOLERANCE_MS ? undefined
        : `it started from the reading of ${new Date(input.fromReading.t).toISOString()}, not the one SWG Assist uses (${new Date(lastFcMs).toISOString()})`;
}

// ------------------------------------------------------------ the log (data/autoSwgShadow.jsonl, one line per check)

export const SHADOW_KEEP_DAYS = 365;
function file(): string { return path.join(process.cwd(), 'data', 'autoSwgShadow.jsonl'); }
let trimmedAt = 0;
export function recordShadow(r: ShadowResult | undefined): void {
    if (!r) return;
    try {
        fs.mkdirSync(path.dirname(file()), { recursive: true });
        fs.appendFileSync(file(), JSON.stringify(r) + '\n');
        if (Date.now() - trimmedAt > 7 * 86400000) {
            trimmedAt = Date.now();
            const from = Date.now() - SHADOW_KEEP_DAYS * 86400000;
            const keep = readShadow(SHADOW_KEEP_DAYS + 1).filter(x => new Date(x.at).getTime() >= from);
            fs.writeFileSync(file(), keep.map(x => JSON.stringify(x)).join('\n') + (keep.length ? '\n' : ''));
        }
    }
    catch (err) { /* a record that cannot be written leaves the check as it is */ }
}
export function readShadow(days: number): ShadowResult[] {
    try {
        if (!fs.existsSync(file())) return [];
        const from = Date.now() - days * 86400000;
        const out: ShadowResult[] = [];
        for (const line of fs.readFileSync(file(), 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { const r = JSON.parse(line); if (new Date(r.at).getTime() >= from) out.push(r); } catch (err) { /* a broken line is skipped */ }
        }
        return out;
    }
    catch (err) { return []; }
}
