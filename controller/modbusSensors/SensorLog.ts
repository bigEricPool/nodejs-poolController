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
// History files for the Modbus sensors: one JSON line per record, one file per month (data/modbusSensors/<name>-YYYY-MM.jsonl), so old
// months are dropped by deleting whole files. Lines are buffered and appended asynchronously (never a synchronous write on the main thread),
// at most once a minute and when njsPC stops. A write error is logged and the lines are kept for the next try (up to a cap).
import * as fs from 'fs';
import * as path from 'path';

const MAX_PENDING = 20000;

export function monthKey(t: number): string {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export class SensorLog {
    private _pending: { t: number, line: string }[] = [];
    private _flushing: Promise<void>;
    constructor(public dir: string, public name: string, public keepDays: () => number, private onError?: (msg: string) => void) { }
    public fileFor(month: string): string { return path.join(this.dir, `${this.name}-${month}.jsonl`); }
    public append(rec: { t: number, [key: string]: any }) {
        if (!rec || !isFinite(rec.t)) return;
        this._pending.push({ t: rec.t, line: JSON.stringify(rec) });
        if (this._pending.length > MAX_PENDING) this._pending.splice(0, this._pending.length - MAX_PENDING);
    }
    public get pendingCount(): number { return this._pending.length; }
    public async flushAsync(): Promise<void> {
        if (this._flushing) { await this._flushing; }
        if (!this._pending.length) return;
        const batch = this._pending.splice(0, this._pending.length);
        this._flushing = (async () => {
            try {
                await fs.promises.mkdir(this.dir, { recursive: true });
                const byMonth = new Map<string, string[]>();
                for (const p of batch) { const k = monthKey(p.t); if (!byMonth.has(k)) byMonth.set(k, []); byMonth.get(k).push(p.line); }
                for (const [k, lines] of byMonth) await fs.promises.appendFile(this.fileFor(k), lines.join('\n') + '\n', 'utf8');
            } catch (err) {
                this._pending.unshift(...batch);
                if (this.onError) this.onError(`${this.name}: ${err.message}`);
            }
        })();
        try { await this._flushing; } finally { this._flushing = null; }
    }
    // The records from..to (ms), oldest first, including ones not yet written.
    public async readAsync(from: number, to: number): Promise<any[]> {
        const out: any[] = [];
        const d = new Date(from); d.setDate(1); d.setHours(0, 0, 0, 0);
        for (let m = d.getTime(); m <= to; m = new Date(new Date(m).getFullYear(), new Date(m).getMonth() + 1, 1).getTime()) {
            let text: string;
            try { text = await fs.promises.readFile(this.fileFor(monthKey(m)), 'utf8'); } catch (err) { continue; }
            for (const line of text.split('\n')) {
                if (!line) continue;
                try { const r = JSON.parse(line); if (r.t >= from && r.t <= to) out.push(r); } catch (err) { }
            }
        }
        for (const p of this._pending) if (p.t >= from && p.t <= to) { try { out.push(JSON.parse(p.line)); } catch (err) { } }
        return out.sort((a, b) => a.t - b.t);
    }
    // Deletes month files that ended more than keepDays ago (0 or less keeps everything).
    public async pruneAsync(now: number = Date.now()): Promise<string[]> {
        const days = this.keepDays();
        if (!(days > 0)) return [];
        const removed: string[] = [];
        let files: string[] = [];
        try { files = await fs.promises.readdir(this.dir); } catch (err) { return removed; }
        const re = new RegExp(`^${this.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d{4})-(\\d{2})\\.jsonl$`);
        for (const f of files) {
            const m = re.exec(f);
            if (!m) continue;
            const end = new Date(parseInt(m[1], 10), parseInt(m[2], 10), 1).getTime();
            if (end < now - days * 86400000) {
                try { await fs.promises.unlink(path.join(this.dir, f)); removed.push(f); } catch (err) { }
            }
        }
        return removed;
    }
}

// The mean of the values over the last windowMs.
export class RollingMean {
    private _v: { t: number, v: number }[] = [];
    constructor(public windowMs: number) { }
    public push(t: number, v: number) { this._v.push({ t: t, v: v }); this.trim(t); }
    public trim(now: number) { while (this._v.length && this._v[0].t < now - this.windowMs) this._v.shift(); }
    public mean(now: number): number {
        this.trim(now);
        if (!this._v.length) return undefined;
        return Math.round(this._v.reduce((s, x) => s + x.v, 0) / this._v.length * 10) / 10;
    }
    public get count(): number { return this._v.length; }
}

// One hour of UV: mean and highest W/m2 and the dose in Wh/m2 (the mean over the hour times one hour, so missing readings do not shrink it).
export interface UvHour { t: number; n: number; mean: number; max: number; whm2: number; }
export function uvHourOf(t: number, values: number[]): UvHour {
    const mean = values.reduce((s, x) => s + x, 0) / values.length;
    return { t: t, n: values.length, mean: Math.round(mean * 10) / 10, max: Math.max(...values), whm2: Math.round(mean * 10) / 10 };
}
export const hourStart = (t: number) => { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); };
