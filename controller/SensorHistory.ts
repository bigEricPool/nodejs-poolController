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

// An hourly record of the solar and air temperature sensors (state.temps.solar and state.temps.air), for the SWG Assist bench: the solar sensor is
// a temperature sensor in the rooftop air by the collectors, so how much warmer it reads than the shaded air sensor is an indirect sign of sun.
// State samples them once a minute (State.sampleTemps), the readings of the hour are averaged when the hour is over, and each hour is one line of
// data/sensorHistoryHourly.jsonl: { t: the hour's start, n: readings, solar: mean, solarHi: highest, air: mean } in F. Kept two years. A reading
// outside -40 to 200 F (an unplugged sensor reads about -1,931) is left out. The readings of the hour in progress are lost on a restart.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger/Logger';

const HOUR_MS = 3600000;
const KEEP_MS = 731 * 24 * HOUR_MS;
export interface SensorHour { t: number; n: number; solar?: number; solarHi?: number; air?: number; }

export function sensorHourOf(t: number, solar: number[], air: number[]): SensorHour {
    const mean = (a: number[]) => Math.round(a.reduce((s, x) => s + x, 0) / a.length * 100) / 100;
    const h: SensorHour = { t: t, n: Math.max(solar.length, air.length) };
    if (solar.length) { h.solar = mean(solar); h.solarHi = Math.max(...solar); }
    if (air.length) h.air = mean(air);
    return h;
}
const usable = (x: any): x is number => typeof x === 'number' && isFinite(x) && x > -40 && x < 200;

export class SensorHistory {
    private hourStart: number | undefined;
    private solar: number[] = [];
    private air: number[] = [];
    private rows: SensorHour[] | undefined;
    private trimmedAt = 0;
    constructor(private fileOf: () => string = () => path.join(process.cwd(), 'data', 'sensorHistoryHourly.jsonl')) { }
    // One minute's readings, in F (the caller converts C).
    public record(solar: number | undefined, air: number | undefined, now: number = Date.now()) {
        const start = Math.floor(now / HOUR_MS) * HOUR_MS;
        if (this.hourStart !== undefined && start !== this.hourStart) this.close();
        this.hourStart = start;
        if (usable(solar)) this.solar.push(solar);
        if (usable(air)) this.air.push(air);
    }
    private close() {
        if (this.hourStart === undefined || (!this.solar.length && !this.air.length)) { this.solar = []; this.air = []; return; }
        const h = sensorHourOf(this.hourStart, this.solar, this.air);
        this.solar = []; this.air = [];
        try {
            const f = this.fileOf();
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.appendFileSync(f, JSON.stringify(h) + '\n');
            if (this.rows) this.rows.push(h);
            if (h.t - this.trimmedAt > 7 * 24 * HOUR_MS) { this.trimmedAt = h.t; this.trim(h.t); }
        }
        catch (err) { logger.warn(`Sensor history: could not save an hour: ${err.message}`); }
    }
    private trim(now: number) {
        const keep = this.all().filter(r => r.t >= now - KEEP_MS);
        if (this.rows && keep.length === this.rows.length) return;
        const f = this.fileOf();
        fs.writeFileSync(f + '.tmp', keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''));
        fs.renameSync(f + '.tmp', f);
        this.rows = keep;
    }
    private all(): SensorHour[] {
        if (this.rows) return this.rows;
        const out: SensorHour[] = [];
        try {
            const f = this.fileOf();
            if (fs.existsSync(f)) for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
                if (!line.trim()) continue;
                try { const r = JSON.parse(line); if (r && typeof r.t === 'number') out.push(r); } catch (err) { /* a broken line is skipped */ }
            }
        }
        catch (err) { logger.warn(`Sensor history: could not read: ${err.message}`); }
        out.sort((a, b) => a.t - b.t);
        this.rows = out;
        return out;
    }
    // The completed hours that start in [from, to), oldest first.
    public hours(from: number, to: number): SensorHour[] { return this.all().filter(r => r.t >= from && r.t < to); }
}
export const sensorHistory = new SensorHistory();
