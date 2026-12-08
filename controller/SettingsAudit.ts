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

// The settings a model's inputs depend on, and when each changed, so a past reading or calculation can be judged with what was in force then
// (the conditions log's 'settings' lines, see SensorHistory.ts). SWG Assist's own settings already have their record (AutoSwgHistory.ts
// 'settings' records) and are not repeated here.
//
// Each check compares a snapshot of each section with the one kept in data/conditionSettings.json (so a change made while njsPC was stopped, or
// by editing a file, is caught at the next start) and writes one line per section that differs: { t, ev: 'settings', section, changes: [{ p, from,
// to }] }, p the path in the section ('pumps.0.relays.1.watts'). The first time a section is seen its values are written once with baseline: true.
// A value whose key names a secret (an API key, a password, a share code, ...) is never written nor kept: only whether it is set (SECRET_MARK),
// so setting or clearing one is noted as { p, redacted: true } and a new value in its place is not seen.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger/Logger';
import { ConditionEvent } from './SensorHistory';

const SECRET = /api[-_]?key|password|passwd|secret|token|sharecode|ssid|passphrase|credential/i;
const MAX_CHANGES = 200;
export type Flat = { [p: string]: any };

// The section as path -> value, leaves only (an empty object or list is a leaf).
export function flatten(x: any, prefix: string = '', out: Flat = {}): Flat {
    if (x === null || typeof x !== 'object' || (Array.isArray(x) ? x.length === 0 : Object.keys(x).length === 0)) {
        if (prefix && typeof x !== 'undefined' && typeof x !== 'function') out[prefix] = Array.isArray(x) ? [] : (x !== null && typeof x === 'object' ? {} : x);
        return out;
    }
    const keys = Array.isArray(x) ? x.map((_, i) => i.toString()) : Object.keys(x);
    for (const k of keys) flatten(x[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
}
export const isSecret = (p: string) => p.split('.').some(k => SECRET.test(k));
// The changes between two flattened snapshots, secrets redacted, paths sorted.
export function diffFlat(a: Flat, b: Flat): { p: string; from?: any; to?: any; redacted?: boolean }[] {
    const out: { p: string; from?: any; to?: any; redacted?: boolean }[] = [];
    const keys = Array.from(new Set(Object.keys(a).concat(Object.keys(b)))).sort();
    for (const p of keys) {
        if (JSON.stringify(a[p]) === JSON.stringify(b[p])) continue;
        if (isSecret(p)) { out.push({ p: p, redacted: true }); continue; }
        const c: any = { p: p };
        if (p in a) c.from = a[p];
        if (p in b) c.to = b[p];
        out.push(c);
    }
    return out;
}
export const SECRET_MARK = '(secret)';
export const masked = (f: Flat): Flat => { const o: Flat = {}; for (const p of Object.keys(f)) o[p] = isSecret(p) ? SECRET_MARK : f[p]; return o; };
export const redacted = (f: Flat): Flat => { const o: Flat = {}; for (const p of Object.keys(f)) if (!isSecret(p)) o[p] = f[p]; return o; };

export class SettingsAudit {
    private kept: { [section: string]: Flat } | undefined;
    constructor(private file: () => string, private write: (evs: ConditionEvent[]) => void) { }
    private load(): { [section: string]: Flat } {
        if (this.kept) return this.kept;
        this.kept = {};
        try { if (fs.existsSync(this.file())) this.kept = JSON.parse(fs.readFileSync(this.file(), 'utf8')) || {}; }
        catch (err) { logger.warn(`Conditions log: could not read the kept settings: ${err.message}`); this.kept = {}; }
        return this.kept;
    }
    // Compares each section given (undefined: not known now, left as it was) and writes what changed. Returns the lines written.
    public check(sections: { [section: string]: any }, now: number = Date.now()): ConditionEvent[] {
        const kept = this.load();
        const evs: ConditionEvent[] = [];
        const t = new Date(now).toISOString();
        for (const name of Object.keys(sections).sort()) {
            const v = sections[name];
            if (typeof v === 'undefined') continue;
            const flat = masked(flatten(v));
            const before = kept[name];
            if (!before) { evs.push({ t: t, ev: 'settings', section: name, baseline: true, values: redacted(flat) }); kept[name] = flat; continue; }
            const changes = diffFlat(before, flat);
            if (!changes.length) continue;
            const e: ConditionEvent = { t: t, ev: 'settings', section: name, changes: changes.slice(0, MAX_CHANGES) };
            if (changes.length > MAX_CHANGES) e.more = changes.length - MAX_CHANGES;
            evs.push(e);
            kept[name] = flat;
        }
        if (!evs.length) return evs;
        this.write(evs);
        try {
            fs.mkdirSync(path.dirname(this.file()), { recursive: true });
            fs.writeFileSync(this.file() + '.tmp', JSON.stringify(kept));
            fs.renameSync(this.file() + '.tmp', this.file());
        }
        catch (err) { logger.warn(`Conditions log: could not keep the settings: ${err.message}`); }
        return evs;
    }
}
