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

// The states the conditions log keeps (SensorHistory.ts), rebuilt for the time before it from njsPC's solar log (logs/solarLog*.log), which
// has logged since 2026-10 each change of:
//   the solar heater          "Solar Heater 1 (heater 256): switching on" / "... switching off"   -> heater256, solar, heater256.cool off
//   nocturnal cooling         "Solar Heater 1 (heater 256): switching to cooling"                 -> heater256, solar, heater256.cool on
// (the body's "heat status off -> cooling" lines are not used: they can go back to off in the same second while the heater keeps cooling)
//   the pump's relays         "NCP: Setting Pump X relays to Relay 1: on, Relay 2: off, ..."      -> pump<id>.r1 ...
//   solar-related circuits    "Solar-related circuit Pool (#6) turned on: ..."                     -> circuit6
// Only a change is written (the pump lines repeat), each with src: 'solarLog', to data/conditionEvents.backfill.jsonl (replaced whole each
// run). Lines from the time the conditions log itself ran are left out. The log's times are the computer's local time; a clock that was
// wrong then (no network, no real-time clock) is wrong here too. Nothing else can be rebuilt: the log holds no reading of the sensors that
// were never logged, nor the waterfall relay, nor REM's connection.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger/Logger';
import { CONDITIONS_V, ConditionEvent } from './SensorHistory';

export interface BackfillContext {
    pumpIdByName: { [name: string]: number };   // the pumps' names as the log gives them
    solarHeaterId?: number;                       // the solar heater (set from the heater lines)
}
const ANSI = /\x1b\[[0-9;]*m/g;
const STAMP = /^\[(\d{2})\/(\d{2})\/(\d{4}), (\d{2}):(\d{2}):(\d{2})\]/;

// The time of a log line (dd/mm/yyyy, local time), or undefined.
export function lineTime(line: string): number | undefined {
    const m = STAMP.exec(line);
    if (!m) return undefined;
    const t = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]).getTime();
    return isFinite(t) ? t : undefined;
}
// The states one line sets ({ key: on }), or undefined when it sets none. `ctx.solarHeaterId` is updated from a heater line.
export function statesOfLine(raw: string, ctx: BackfillContext): { [k: string]: boolean } | undefined {
    const line = raw.replace(ANSI, '');
    let m = /: Solar .* \(heater (\d+)\): switching (on|off|to cooling)\s*$/.exec(line);
    if (m) {
        ctx.solarHeaterId = +m[1];
        const on = m[2] !== 'off';
        return { [`heater${m[1]}`]: on, solar: on, [`heater${m[1]}.cool`]: m[2] === 'to cooling' };
    }
    m = /NCP: Setting Pump (.+?) relays to (.*)$/.exec(line);
    if (m) {
        const id = ctx.pumpIdByName[m[1]];
        if (typeof id !== 'number') return undefined;
        const list = m[2].split(/Solar heaters?:/)[0];
        const out: { [k: string]: boolean } = {};
        const re = /Relay (\d+): (on|off)/g;
        let r: RegExpExecArray | null;
        while ((r = re.exec(list))) out[`pump${id}.r${r[1]}`] = r[2] === 'on';
        return Object.keys(out).length ? out : undefined;
    }
    m = /Solar-related circuit .* \(#(\d+)\) turned (on|off)/.exec(line);
    if (m) return { [`circuit${m[1]}`]: m[2] === 'on' };
    return undefined;
}
// The change lines from log text (oldest first, lines of one file in order), starting from the states in `last`, before `until`.
export function eventsFromLog(text: string, ctx: BackfillContext, last: { [k: string]: boolean }, until: number = Infinity): ConditionEvent[] {
    const out: ConditionEvent[] = [];
    for (const line of text.split('\n')) {
        const t = lineTime(line);
        if (typeof t !== 'number' || t >= until) continue;
        const st = statesOfLine(line, ctx);
        if (!st) continue;
        for (const k of Object.keys(st)) {
            if (last[k] === st[k]) continue;
            last[k] = st[k];
            out.push({ t: new Date(t).toISOString(), v: CONDITIONS_V, k: k, on: st[k], src: 'solarLog' });
        }
    }
    return out;
}
// The solar log files of a folder, oldest first (their names carry the time they were started).
export function solarLogFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => /^solarLog.*\.log$/.test(f)).sort().map(f => path.join(dir, f));
}
// Rebuilds the backfill file from the solar logs. `until`: the first time the conditions log itself ran.
export async function backfillFromSolarLogs(logDir: string, outFile: string, ctx: BackfillContext, until: number = Infinity): Promise<{ files: number; events: number; from?: string; to?: string }> {
    const files = solarLogFiles(logDir);
    const last: { [k: string]: boolean } = {};
    let all: ConditionEvent[] = [];
    for (const f of files) {
        let text = '';
        try { text = await fs.promises.readFile(f, 'utf8'); } catch (err) { logger.warn(`Conditions log backfill: could not read ${path.basename(f)}: ${err.message}`); continue; }
        all = all.concat(eventsFromLog(text, ctx, last, until));
        await new Promise<void>(r => setImmediate(r));
    }
    all.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    await fs.promises.mkdir(path.dirname(outFile), { recursive: true });
    await fs.promises.writeFile(outFile + '.tmp', all.map(e => JSON.stringify(e)).join('\n') + (all.length ? '\n' : ''));
    await fs.promises.rename(outFile + '.tmp', outFile);
    return { files: files.length, events: all.length, from: all.length ? all[0].t : undefined, to: all.length ? all[all.length - 1].t : undefined };
}
