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

// One sample of the conditions log (SensorHistory.ts), read from what njsPC already knows: nothing here asks a device. Each part is read on its
// own, so one that fails leaves only its own fields missing.
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config/Config';
import { logger } from '../logger/Logger';
import { sys } from './Equipment';
import { state } from './State';
import { ConditionSample, sensorHistory } from './SensorHistory';
import { SettingsAudit } from './SettingsAudit';
import { backfillFromSolarLogs, BackfillContext } from './ConditionBackfill';
import { pumpPower } from './PumpPower';
import { weatherHistory } from './WeatherHistory';
import { chlorinatorHasPower, COMM_FRESH_SEC } from './ChlorinatorLogService';
import { SOLAR_RETURN_FLUSH_MS } from './solar/SolarRuntime';

// The REM servers njsPC talks to, given at start (web/Server.ts), so this file needs no import of the web layer.
let remServers: () => { name: string; isConnected: boolean }[] = () => [];
export function setConditionRemServers(fn: () => { name: string; isConnected: boolean }[]) { remServers = fn; }

// njsPC's sensor names (state.temps) as the conditions log names them.
const RETURN_KEY: { [name: string]: string } = { waterSensor1: 'water1', waterSensor2: 'water2', solar: 'solar', solarSensor2: 'solar2', air: 'air' };
let solarOnSince: number | undefined;
const part = (fn: () => void) => { try { fn(); } catch (err) { /* this part stays missing */ } };

export function readConditions(now: number = Date.now()): ConditionSample {
    const s: ConditionSample = { temps: {}, on: {} };
    part(() => {
        const c = sys.board.valueMaps.tempUnits.getName(state.temps.units) === 'C';
        const toF = (x: any) => typeof x === 'number' && isFinite(x) ? (c ? x * 9 / 5 + 32 : x) : undefined;
        const t: any = state.temps;
        // water1 the pool water (with flow), water2 the second body's water on a dual-body pool only (a single-body pool can hold an old value
        // there that nothing updates: 85.94 on this pool in 2026-12), solar the array sensor, solar2 the second solar sensor (on this pool the
        // solar return), air the air
        s.temps.water1 = toF(t.waterSensor1);
        if (sys.equipment.dual) s.temps.water2 = toF(t.waterSensor2);
        s.temps.solar = toF(t.solar);
        s.temps.solar2 = toF(t.solarSensor2);
        s.temps.air = toF(t.air);
    });
    part(() => { for (const b of state.temps.bodies.toArray()) s.on[`body${b.id}`] = !!b.isOn; });
    part(() => { for (const c of state.circuits.toArray()) s.on[`circuit${c.id}`] = !!c.isOn; });
    part(() => { for (const f of state.features.toArray()) s.on[`feature${f.id}`] = !!f.isOn; });
    part(() => { for (const g of state.circuitGroups.toArray()) s.on[`group${g.id}`] = !!g.isOn; });
    part(() => {
        let anyRunning = false;
        for (const p of sys.pumps.toArray()) {
            if (p.isActive === false) continue;
            const ps = state.pumps.getItemById(p.id);
            const bits = ps.relay || 0;
            const relays: any[] = p.relays ? p.relays.toArray() : [];
            for (let i = 0; i < relays.length; i++) { const id = relays[i].id || i + 1; s.on[`pump${p.id}.r${id}`] = ((bits >> (id - 1)) & 1) === 1; }
            if (bits > 0 || (typeof ps.rpm === 'number' && ps.rpm > 0) || (typeof ps.watts === 'number' && ps.watts > 0)) anyRunning = true;
        }
        const flow = anyRunning || state.temps.bodies.toArray().some(b => b.isOn);
        s.flowAt = s.flowAt || {};
        s.flowAt.water1 = flow;
        if (sys.equipment.dual) s.flowAt.water2 = flow;
    });
    part(() => {
        let solarOn = false, anySolar = false;
        for (const h of sys.heaters.toArray()) {
            const hs = state.heaters.getItemById(h.id);
            s.on[`heater${h.id}`] = !!hs.isOn;
            if (sys.board.valueMaps.heaterTypes.transform(h.type).name === 'solar') {
                anySolar = true;
                s.on[`heater${h.id}.cool`] = !!hs.isOn && !!hs.isCooling;
                if (hs.isOn) solarOn = true;
            }
        }
        if (anySolar) s.on.solar = solarOn;
        // The solar return reads the water from the collectors only while the valve is open, once the water that stood in the pipe has gone by
        // (SOLAR_RETURN_FLUSH_MS after solar came on, as the solar decision uses it). After a restart the run is counted from when it is first seen.
        if (!solarOn) solarOnSince = undefined;
        else if (typeof solarOnSince !== 'number') solarOnSince = now;
        const ret = RETURN_KEY[((config.getSection('controller') || {}).solar || {}).returnSensor];
        if (anySolar && ret) { s.flowAt = s.flowAt || {}; s.flowAt[ret] = solarOn && now - solarOnSince >= SOLAR_RETURN_FLUSH_MS; }
    });
    part(() => { s.speed = pumpPower.speedsNow(); });
    part(() => {
        s.chlor = {};
        for (const ch of sys.chlorinators.toArray()) {
            const cs = state.chlorinators.getItemById(ch.id);
            part(() => { const p = chlorinatorHasPower(ch); if (typeof p === 'boolean') s.on[`chlor${ch.id}.power`] = p; });
            const last = typeof cs.lastComm === 'number' && cs.lastComm > 0 ? cs.lastComm : undefined;
            s.on[`chlor${ch.id}.answering`] = !!last && now - last < COMM_FRESH_SEC * 1000;
            s.chlor[ch.id] = { set: cs.poolSetpoint, tgt: cs.targetOutput, out: cs.currentOutput, st: cs.status, salt: cs.saltLevel };
        }
    });
    part(() => { for (const r of remServers()) s.on[`rem.${r.name}`] = !!r.isConnected; });
    part(() => {
        const ok = weatherHistory.fetchOk(config.getSection('weather'));
        if (typeof ok === 'boolean') s.on.weather = ok;
    });
    return s;
}

// The settings sections the conditions log follows (SettingsAudit.ts). SWG Assist's settings have their own record (AutoSwgHistory.ts).
export function readSettingsSections(dataDir: string = path.join(process.cwd(), 'data')): { [section: string]: any } {
    const out: { [section: string]: any } = {};
    const take = (name: string, fn: () => any) => { try { const v = fn(); if (typeof v !== 'undefined') out[name] = JSON.parse(JSON.stringify(v)); } catch (err) { /* left as it was */ } };
    take('solar', () => (config.getSection('controller') || {}).solar);
    take('weather', () => config.getSection('weather'));
    take('pumpPower', () => config.getSection('pumpPower'));
    take('plugins', () => config.getSection('plugins'));
    take('location', () => sys.general.location.get());
    take('bodies', () => sys.bodies.get());
    take('pumps', () => sys.pumps.get());
    take('heaters', () => sys.heaters.get());
    take('chlorinators', () => sys.chlorinators.get());
    take('circuits', () => sys.circuits.get());
    take('features', () => sys.features.get());
    take('circuitGroups', () => sys.circuitGroups.get());
    take('valves', () => sys.valves.get());
    take('modbusSensors', () => (sys as any).modbusSensors ? (sys as any).modbusSensors.get() : undefined);
    // a schedule's times worked out from the sun change every day: only its own settings are followed
    take('schedules', () => sys.schedules.get().map((x: any) => {
        const c = { ...x };
        if (c.startTimeType) delete c.startTime;
        if (c.endTimeType) delete c.endTime;
        return c;
    }));
    take('bench', () => { const f = path.join(dataDir, 'autoSwgBench.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined; });
    return out;
}

const AUDIT_FIRST_MS = 60000, AUDIT_EVERY_MS = 15 * 60000;
let auditTimer: NodeJS.Timeout | undefined;
export const settingsAudit = new SettingsAudit(() => path.join(process.cwd(), 'data', 'conditionSettings.json'), evs => sensorHistory.appendEvents(evs));
function auditNow() { try { settingsAudit.check(readSettingsSections()); } catch (err) { logger.warn(`Conditions log: could not check the settings: ${err.message}`); } }
// Starts the conditions log (State.ts init): the samples, the settings check a minute after the start and every 15 minutes, and the backfill
// from the older logs once (ConditionBackfill.ts).
export function startConditionsLog() {
    sensorHistory.start(() => readConditions());
    if (auditTimer) return;
    setTimeout(() => {
        auditNow();
        auditTimer = setInterval(auditNow, AUDIT_EVERY_MS);
        if (!fs.existsSync(sensorHistory.backfillFile())) void rebuildConditionBackfill().catch(err => logger.warn(`Conditions log backfill: ${err.message}`));
    }, AUDIT_FIRST_MS);
}
// Rebuilds data/conditionEvents.backfill.jsonl from logs/solarLog*.log (ConditionBackfill.ts), up to the first start of the conditions log.
export async function rebuildConditionBackfill(): Promise<{ files: number; events: number; from?: string; to?: string; until: string }> {
    const ctx: BackfillContext = { pumpIdByName: {} };
    for (const p of sys.pumps.toArray()) if (p.name) ctx.pumpIdByName[p.name] = p.id;
    const solar = sys.heaters.toArray().find(h => sys.board.valueMaps.heaterTypes.transform(h.type).name === 'solar');
    if (solar) ctx.solarHeaterId = solar.id;
    const firstStart = sensorHistory.events(0, Infinity, false).find(e => e.ev === 'start');
    const until = firstStart ? Date.parse(firstStart.t) : Date.now();
    const r = await backfillFromSolarLogs(path.join(process.cwd(), 'logs'), sensorHistory.backfillFile(), ctx, until);
    logger.info(`Conditions log: rebuilt ${r.events} state changes from ${r.files} solar logs${r.from ? ` (${r.from} to ${r.to})` : ''}.`);
    return { ...r, until: new Date(until).toISOString() };
}
export function stopConditionsLog() { if (auditTimer) clearInterval(auditTimer); auditTimer = undefined; sensorHistory.stop(); }
