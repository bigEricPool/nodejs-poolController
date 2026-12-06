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
// Modbus RTU sensors that njsPC polls itself, on the primary RS485 port or an auxiliary one (controller.commsN in config.json).
// Configuration is sys.modbusSensors (poolConfig.json, so it is part of the backup and restore), the latest readings state.modbusSensors
// (emitted as 'modbusSensor'), history data/modbusSensors/*.jsonl.
//
// uv     every reading is logged; state keeps the mean over avgMinutes (frame shadows come and go), and each hour's mean, highest and
//        dose (Wh/m2) go to the hourly file.
// level  every reading is logged with the equipment signature at that moment (pump relays or on/off, valve positions, chosen circuits;
//        never the pump speed) and whether that signature had held for the settle time. The step each signature change makes is logged as a
//        transition, and the median steps give each signature's offset from the reference one, so readings in different equipment states
//        can be compared. At the scheduled times a reading session takes `samples` settled readings and logs their median, corrected to
//        the reference signature.
//
// Wiring (explicit, no runtime registration): app.ts initAsync/stopAsync, web/Server.ts routes, SystemCommands.restore/validateRestore.
import * as path from 'path';
import { logger } from '../../logger/Logger';
import { ModbusSensor, sys } from '../Equipment';
import { ModbusSensorState, state } from '../State';
import { conn } from '../comms/Comms';
import { EquipmentNotFoundError, InvalidEquipmentDataError } from '../Errors';
import { ModbusTransport, PortPoller, PollJob, readWithRetries, SensorHealth } from './ModbusPoller';
import { ModbusSimulator, SimulatedTransport } from './ModbusSimulator';
import { PortTransport } from './PortTransport';
import {
    decodeDistance, decodeTemperature, decodeUv, LEVEL_REGISTER_FILTERED, LEVEL_REGISTER_REALTIME, LEVEL_REGISTER_TEMP, levelInUnits,
    MM_PER_IN, SENSOR_TYPES, TYPE_INFO, UV_REGISTER, zeroFromLevel
} from './ModbusSensorTypes';
import {
    commonSignature, EquipmentSnapshot, isSettled, LevelReading, LevelSession, median, nextScheduled, Offset, offsets, parseTimes, signatureOf,
    summarizeSession, Transition, transitions
} from './LevelAnalysis';
import { hourStart, RollingMean, SensorLog, uvHourOf } from './SensorLog';

const LONG_KEEP_DAYS = 731;
const RECENT_MS = 2 * 86400000;              // level readings kept in memory for the transitions
const SIGNATURE_CHECK_MS = 5000;
const FLUSH_MS = 60000;

interface Session { start: number; samples: number[]; sig: string; }
class SensorRuntime {
    public health: SensorHealth;
    public polls = 0;
    // uv
    public rolling: RollingMean;
    public hour: number;
    public hourValues: number[] = [];      // uv: the hour's readings; level: the hour's settled distances
    public hourRef: number[] = [];         // level: the hour's settled distances corrected to the reference signature
    public hourSigs: string[] = [];
    // The hourly records and (level) the scheduled readings, kept in memory for quick lookups (as far back as their files are kept).
    public hourly: any[] = [];
    public sessions: any[] = [];
    // level
    public sig: string;
    public since: number;
    public recent: LevelReading[] = [];
    public steps: Transition[] = [];
    public lastStepT = 0;
    public session: Session;
    public sessionTimer: NodeJS.Timeout;
    public logs: { [kind: string]: SensorLog } = {};
    constructor(faultAfter: number) { this.health = new SensorHealth(faultAfter); }
}

export class ModbusSensorManager {
    public dataDir = path.posix.join(process.cwd(), 'data', 'modbusSensors');
    public simulator = new ModbusSimulator();
    private _portTransport: ModbusTransport = new PortTransport();
    private _simTransport: ModbusTransport = new SimulatedTransport(this.simulator);
    private _pollers = new Map<number, PortPoller>();
    private _rt = new Map<number, SensorRuntime>();
    private _timers: NodeJS.Timeout[] = [];
    private _started = false;

    public async initAsync() {
        try {
            this._started = true;
            await this.syncAsync();
            const every = (ms: number, fn: () => any) => {
                const t = setInterval(() => { try { const p = fn(); if (p && p.catch) p.catch(err => logger.error(`Modbus sensors: ${err.message}`)); } catch (err) { logger.error(`Modbus sensors: ${err.message}`); } }, ms);
                if (t.unref) t.unref();
                this._timers.push(t);
            };
            every(SIGNATURE_CHECK_MS, () => this.checkSignatures());
            every(FLUSH_MS, () => this.flushAsync());
            every(6 * 3600000, () => this.pruneAsync());
            this.pruneAsync().catch(() => { });
        } catch (err) { logger.error(`Modbus sensors could not start: ${err.message}`); }
    }
    public async stopAsync() {
        this._started = false;
        for (const t of this._timers) clearInterval(t);
        this._timers = [];
        for (const p of this._pollers.values()) await p.stopAsync();
        this._pollers.clear();
        for (const rt of this._rt.values()) if (rt.sessionTimer) clearTimeout(rt.sessionTimer);
        for (const [id, rt] of this._rt) this.closeHour(id, rt, Date.now(), true);
        await this.flushAsync();
    }
    // Brings the pollers, runtimes and state in line with the configuration. Called at start and after every config change.
    public async syncAsync() {
        const ids = new Set<number>();
        for (let i = 0; i < sys.modbusSensors.length; i++) ids.add(sys.modbusSensors.getItemByIndex(i).id);
        // Sensors that were removed.
        for (const id of Array.from(this._rt.keys())) {
            if (!ids.has(id)) {
                const rt = this._rt.get(id);
                if (rt.sessionTimer) clearTimeout(rt.sessionTimer);
                this.closeHour(id, rt, Date.now(), true);
                for (const l of Object.values(rt.logs)) await l.flushAsync();
                this._rt.delete(id);
            }
        }
        for (let i = state.modbusSensors.length - 1; i >= 0; i--) {
            const s = state.modbusSensors.getItemByIndex(i);
            if (!ids.has(s.id)) state.modbusSensors.removeItemById(s.id);
        }
        for (const p of this._pollers.values()) for (const id of Array.from(ids).concat(Array.from(this._rt.keys()))) p.remove(`sensor${id}`);
        if (!this._started) return;
        for (let i = 0; i < sys.modbusSensors.length; i++) {
            const cfg = sys.modbusSensors.getItemByIndex(i);
            const ss = state.modbusSensors.getItemById(cfg.id, true);
            ss.name = cfg.name;
            ss.type = cfg.type;
            ss.units = cfg.type === 'level' ? (cfg.units === 'mm' ? 'mm' : 'in') : TYPE_INFO.uv.units;
            let rt = this._rt.get(cfg.id);
            if (!rt) { rt = new SensorRuntime(cfg.faultAfter); this._rt.set(cfg.id, rt); await this.loadRuntimeAsync(cfg, rt); }
            rt.health.faultAfter = cfg.faultAfter;
            if (cfg.type === 'uv') {
                const ms = Math.max(1, cfg.avgMinutes || 20) * 60000;
                if (!rt.rolling || rt.rolling.windowMs !== ms) rt.rolling = new RollingMean(ms);
                ss.avgMinutes = cfg.avgMinutes;
            }
            if (!cfg.isActive) { ss.fault = false; ss.faultText = 'disabled'; continue; }
            if (ss.faultText === 'disabled') ss.faultText = undefined;
            let poller = this._pollers.get(cfg.portId || 0);
            if (!poller) {
                poller = new PortPoller(cfg.portId || 0, (key, err) => logger.error(`Modbus sensor ${key}: ${err && err.message}`));
                this._pollers.set(cfg.portId || 0, poller);
                poller.start();
            }
            poller.add(this.jobFor(cfg.id), 2000 + i * 500);
            if (cfg.type === 'level') this.armSchedule(cfg, rt);
        }
        state.emitEquipmentChanges();
    }
    private jobFor(id: number): PollJob {
        return {
            key: `sensor${id}`,
            intervalMs: () => {
                const cfg = sys.modbusSensors.find(s => s.id === id);
                if (!cfg) return 60000;
                const rt = this._rt.get(id);
                if (rt && rt.session && cfg.schedule) return Math.max(2, cfg.schedule.sampleSeconds || 6) * 1000;
                return Math.max(5, cfg.pollSeconds || TYPE_INFO[cfg.type]?.defaultPollSeconds || 60) * 1000;
            },
            run: () => this.pollAsync(id)
        };
    }
    private logFor(cfg: ModbusSensor, rt: SensorRuntime, kind: string): SensorLog {
        if (!rt.logs[kind]) {
            const name = `${cfg.type}-${cfg.id}${kind === 'raw' ? '' : '-' + kind}`;
            const keep = kind === 'raw' ? () => { const c = sys.modbusSensors.find(s => s.id === cfg.id); return c ? c.keepDays : 90; } : () => LONG_KEEP_DAYS;
            rt.logs[kind] = new SensorLog(this.dataDir, name, keep, msg => logger.warn(`Modbus sensor history: ${msg}`));
        }
        return rt.logs[kind];
    }
    // Reloads what the level analysis needs after a restart: the last two days of readings and the transitions of the last offsetDays.
    private async loadRuntimeAsync(cfg: ModbusSensor, rt: SensorRuntime) {
        const now = Date.now();
        try {
            rt.hourly = await this.logFor(cfg, rt, 'hourly').readAsync(now - LONG_KEEP_DAYS * 86400000, now);
            if (cfg.type === 'level') rt.sessions = await this.logFor(cfg, rt, 'sessions').readAsync(now - LONG_KEEP_DAYS * 86400000, now);
        } catch (err) { logger.warn(`Modbus sensor ${cfg.id}: could not reload its hourly history: ${err.message}`); }
        if (cfg.type !== 'level') return;
        try {
            const raw = await this.logFor(cfg, rt, 'raw').readAsync(now - RECENT_MS, now);
            rt.recent = raw.filter(r => typeof r.d === 'number' && r.sig !== undefined).map(r => ({ t: r.t, mm: -r.d, sig: r.sig, since: r.since }));
            rt.steps = await this.logFor(cfg, rt, 'transitions').readAsync(now - Math.max(1, cfg.offsetDays || 30) * 86400000, now);
            rt.lastStepT = rt.steps.length ? rt.steps[rt.steps.length - 1].t : 0;
        } catch (err) { logger.warn(`Modbus sensor ${cfg.id}: could not reload its history: ${err.message}`); }
    }
    private transportFor(cfg: ModbusSensor): ModbusTransport {
        if (cfg.simulate) {
            this.simulator.add(cfg.portId || 0, {
                type: cfg.type as any, address: cfg.address,
                offsetMm: () => {
                    // Simulated equipment effect: each running pump draws the water down 6 mm, each diverted valve holds 3 mm.
                    const snap = this.snapshot(cfg);
                    return -6 * snap.pumps.filter(p => p.relay > 0 || p.isOn).length - 3 * snap.valves.filter(v => v.isDiverted).length;
                }
            });
            return this._simTransport;
        }
        return this._portTransport;
    }
    // One poll of a sensor. Never throws.
    public async pollAsync(id: number) {
        const cfg = sys.modbusSensors.find(s => s.id === id);
        const rt = this._rt.get(id);
        if (!cfg || !rt || !cfg.isActive) return;
        const ss = state.modbusSensors.getItemById(id, true);
        const transport = this.transportFor(cfg);
        const timeoutMs = cfg.timeoutMs || TYPE_INFO[cfg.type]?.timeoutMs || 1000;
        const now = () => Date.now();
        rt.polls++;
        try {
            if (cfg.type === 'uv') {
                const r = await readWithRetries(transport, { portId: cfg.portId || 0, address: cfg.address, start: UV_REGISTER, count: 1, timeoutMs: timeoutMs }, cfg.retries);
                if (r.ok === false) return this.failed(cfg, rt, ss, r.text);
                const d = decodeUv(r.registers[0]);
                if (!d.ok) return this.failed(cfg, rt, ss, d.text);
                const t = now();
                this.closeHour(id, rt, t, false);
                rt.hourValues.push(d.value);
                rt.rolling.push(t, d.value);
                ss.value = d.value;
                ss.avg = rt.rolling.mean(t);
                ss.lastRead = t;
                this.logFor(cfg, rt, 'raw').append({ t: t, v: d.value });
                this.succeeded(cfg, rt, ss);
            }
            else if (cfg.type === 'level') {
                const reg = cfg.register === 'realtime' ? LEVEL_REGISTER_REALTIME : LEVEL_REGISTER_FILTERED;
                const r = await readWithRetries(transport, { portId: cfg.portId || 0, address: cfg.address, start: reg, count: 1, timeoutMs: timeoutMs }, cfg.retries);
                if (r.ok === false) return this.failed(cfg, rt, ss, r.text);
                const d = decodeDistance(r.registers[0]);
                if (!d.ok) return this.failed(cfg, rt, ss, d.text);
                let temp: number;
                if (cfg.tempEvery > 0 && (rt.polls % cfg.tempEvery === 1 || cfg.tempEvery === 1)) {
                    const rtmp = await readWithRetries(transport, { portId: cfg.portId || 0, address: cfg.address, start: LEVEL_REGISTER_TEMP, count: 1, timeoutMs: timeoutMs }, 0);
                    if (rtmp.ok === true) { const dt = decodeTemperature(rtmp.registers[0]); if (dt.ok) temp = dt.value; }
                }
                const t = now();
                this.checkSignature(cfg, rt, t);
                const settleMs = Math.max(0, cfg.settleMinutes || 0) * 60000;
                const reading: LevelReading = { t: t, mm: -d.value, sig: rt.sig, since: rt.since };
                const settled = isSettled(reading, settleMs);
                rt.recent.push(reading);
                while (rt.recent.length && rt.recent[0].t < t - RECENT_MS) rt.recent.shift();
                const hasZero = typeof cfg.zeroDistanceMm === 'number' && isFinite(cfg.zeroDistanceMm);
                ss.distanceMm = d.value;
                ss.value = hasZero ? levelInUnits(d.value, cfg.zeroDistanceMm, cfg.units) : undefined;
                ss.signature = rt.sig;
                ss.settled = settled;
                if (typeof temp === 'number') ss.temp = temp;
                ss.lastRead = t;
                const rec: any = { t: t, d: d.value, sig: rt.sig, since: rt.since, s: settled ? 1 : 0 };
                if (typeof temp === 'number') rec.temp = temp;
                this.logFor(cfg, rt, 'raw').append(rec);
                this.updateSteps(cfg, rt, t);
                const off = this.offsetFor(cfg, rt, rt.sig);
                ss.refValue = hasZero && settled && off ? levelInUnits(d.value + off.offsetMm, cfg.zeroDistanceMm, cfg.units) : undefined;
                this.closeHour(id, rt, t, false);
                if (settled) {
                    rt.hourValues.push(d.value);
                    rt.hourSigs.push(rt.sig);
                    if (off) rt.hourRef.push(d.value + off.offsetMm);
                }
                if (rt.session) this.sessionReading(cfg, rt, ss, t, d.value, settled);
                this.succeeded(cfg, rt, ss);
            }
        } catch (err) {
            this.failed(cfg, rt, ss, err && err.message ? err.message : String(err));
        }
    }
    private succeeded(cfg: ModbusSensor, rt: SensorRuntime, ss: ModbusSensorState) {
        if (rt.health.success()) logger.info(`Modbus sensor ${cfg.name || cfg.id} (port ${cfg.portId || 0} address ${cfg.address}) is reading again`);
        ss.fault = false;
        ss.faultText = undefined;
        ss.okCount = rt.health.okCount;
        ss.consecutiveFailures = 0;
        state.emitEquipmentChanges();
    }
    private failed(cfg: ModbusSensor, rt: SensorRuntime, ss: ModbusSensorState, text: string) {
        const changed = rt.health.failure(text);
        if (changed) logger.warn(`Modbus sensor ${cfg.name || cfg.id} (port ${cfg.portId || 0} address ${cfg.address}) is faulted after ${rt.health.consecutiveFailures} failed polls: ${text}`);
        else logger.debug(`Modbus sensor ${cfg.name || cfg.id}: ${text}`);
        ss.errorCount = rt.health.errorCount;
        ss.consecutiveFailures = rt.health.consecutiveFailures;
        if (rt.health.faulted) { ss.fault = true; ss.faultText = text; }
        state.emitEquipmentChanges();
    }
    // When the hour has turned (or at stop), writes the finished hour. UV: mean, highest and dose. Level: the median settled distance, the
    // median corrected to the reference signature (when its offsets were known), and the most common signature; in mm of distance, so a
    // later change of the mark still converts them.
    private closeHour(id: number, rt: SensorRuntime, t: number, force: boolean) {
        const cfg = sys.modbusSensors.find(s => s.id === id);
        if (!cfg) return;
        const h = hourStart(t);
        if (rt.hour === undefined) rt.hour = h;
        if ((h !== rt.hour || force) && rt.hourValues.length) {
            let rec: any;
            if (cfg.type === 'uv') rec = uvHourOf(rt.hour, rt.hourValues);
            else {
                rec = { t: rt.hour, n: rt.hourValues.length, d: median(rt.hourValues), sig: commonSignature(rt.hourSigs.map(s => ({ t: 0, mm: 0, sig: s, since: 0 }))) };
                if (rt.hourRef.length) rec.dRef = Math.round(median(rt.hourRef) * 10) / 10;
            }
            this.logFor(cfg, rt, 'hourly').append(rec);
            rt.hourly.push(rec);
            while (rt.hourly.length && rt.hourly[0].t < t - LONG_KEEP_DAYS * 86400000) rt.hourly.shift();
            rt.hourValues = []; rt.hourRef = []; rt.hourSigs = [];
        }
        if (h !== rt.hour) rt.hour = h;
    }

    // ---- Lookups for other parts of njsPC (no file reads, so they can be called while answering a request)
    // The first active sensor of a type (lowest id), the one the lookups below use when no id is given.
    public firstOfType(type: string): ModbusSensor {
        let best: ModbusSensor;
        for (let i = 0; i < sys.modbusSensors.length; i++) {
            const s = sys.modbusSensors.getItemByIndex(i);
            if (s.type === type && s.isActive && (!best || s.id < best.id)) best = s;
        }
        return best;
    }
    // UV by the hour: { t (hour start), n, mean, max, whm2 }.
    public uvHours(from: number, to: number, id?: number): any[] {
        const cfg = typeof id === 'number' ? sys.modbusSensors.find(s => s.id === id) : this.firstOfType('uv');
        const rt = cfg ? this._rt.get(cfg.id) : undefined;
        if (!cfg || !rt || cfg.type !== 'uv') return [];
        return rt.hourly.filter(r => r.t >= from && r.t <= to);
    }
    // Level by the hour, against the mark in the sensor's units: { t (hour start), n, level, refLevel?, units, sig }. Empty until the mark is set.
    public levelHours(from: number, to: number, id?: number): any[] {
        const cfg = typeof id === 'number' ? sys.modbusSensors.find(s => s.id === id) : this.firstOfType('level');
        const rt = cfg ? this._rt.get(cfg.id) : undefined;
        if (!cfg || !rt || cfg.type !== 'level' || typeof cfg.zeroDistanceMm !== 'number') return [];
        const units = cfg.units === 'mm' ? 'mm' : 'in';
        return rt.hourly.filter(r => r.t >= from && r.t <= to && typeof r.d === 'number').map(r => {
            const o: any = { t: r.t, n: r.n, level: levelInUnits(r.d, cfg.zeroDistanceMm, cfg.units), units: units, sig: r.sig };
            if (typeof r.dRef === 'number') o.refLevel = levelInUnits(r.dRef, cfg.zeroDistanceMm, cfg.units);
            return o;
        });
    }
    // One level per local day from the scheduled readings: the day's last complete reading, corrected to the reference signature when its
    // offset was known. { t, date, level, refLevel?, units, n, spreadMm, sig }. Empty until the mark is set.
    public dailyLevels(from: number, to: number, id?: number): any[] {
        const cfg = typeof id === 'number' ? sys.modbusSensors.find(s => s.id === id) : this.firstOfType('level');
        const rt = cfg ? this._rt.get(cfg.id) : undefined;
        if (!cfg || !rt || cfg.type !== 'level' || typeof cfg.zeroDistanceMm !== 'number') return [];
        const units = cfg.units === 'mm' ? 'mm' : 'in';
        const byDay = new Map<string, any>();
        for (const s of rt.sessions) {
            if (s.failed || typeof s.mm !== 'number' || s.t < from || s.t > to) continue;
            const d = new Date(s.t);
            byDay.set(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, s);
        }
        return Array.from(byDay.entries()).map(([date, s]) => {
            const o: any = { t: s.t, date: date, level: levelInUnits(-s.mm, cfg.zeroDistanceMm, cfg.units), units: units, n: s.n, spreadMm: Math.round((s.maxMm - s.minMm) * 10) / 10, sig: s.sig };
            if (typeof s.refMm === 'number') o.refLevel = levelInUnits(-s.refMm, cfg.zeroDistanceMm, cfg.units);
            return o;
        }).sort((a, b) => a.t - b.t);
    }
    // The latest readings of the first UV and level sensors, for a dashboard.
    public current(): { uv?: any, level?: any } {
        const out: { uv?: any, level?: any } = {};
        for (const type of ['uv', 'level']) {
            const cfg = this.firstOfType(type);
            const ss = cfg ? state.modbusSensors.getItemById(cfg.id) : undefined;
            if (ss) out[type] = ss.getExtended();
        }
        return out;
    }

    // ---- Level: equipment signature, transitions, offsets, scheduled readings
    public snapshot(cfg: ModbusSensor): EquipmentSnapshot {
        const snap: EquipmentSnapshot = { pumps: [], valves: [], circuits: [] };
        for (let i = 0; i < state.pumps.length; i++) {
            const p = state.pumps.getItemByIndex(i);
            const relay = typeof p.relay === 'number' ? p.relay : undefined;
            snap.pumps.push({ id: p.id, relay: relay, isOn: (p.rpm > 0) || (p.flow > 0) || (p.watts > 0) || (relay > 0) });
        }
        for (let i = 0; i < state.valves.length; i++) {
            const v = state.valves.getItemByIndex(i);
            snap.valves.push({ id: v.id, isDiverted: v.isDiverted });
        }
        for (const cid of cfg.tagCircuits) {
            const c: any = state.circuits.find(x => x.id === cid) || state.features.find(x => x.id === cid);
            if (c) snap.circuits.push({ id: cid, isOn: !!c.isOn });
        }
        return snap;
    }
    private checkSignature(cfg: ModbusSensor, rt: SensorRuntime, t: number) {
        const sig = signatureOf(this.snapshot(cfg));
        if (sig !== rt.sig) {
            if (rt.sig !== undefined) logger.debug(`Modbus level sensor ${cfg.name || cfg.id}: equipment changed '${rt.sig}' -> '${sig}'`);
            rt.sig = sig;
            // At start the signature's age is unknown: count it from now, so the first readings are not taken as settled.
            rt.since = t;
            const ss = state.modbusSensors.getItemById(cfg.id);
            if (ss) { ss.signature = sig; ss.settled = false; }
        }
    }
    private checkSignatures() {
        const t = Date.now();
        for (let i = 0; i < sys.modbusSensors.length; i++) {
            const cfg = sys.modbusSensors.getItemByIndex(i);
            const rt = this._rt.get(cfg.id);
            if (cfg.type === 'level' && cfg.isActive && rt) this.checkSignature(cfg, rt, t);
        }
    }
    private updateSteps(cfg: ModbusSensor, rt: SensorRuntime, t: number) {
        const settleMs = Math.max(0, cfg.settleMinutes || 0) * 60000, windowMs = Math.max(1, cfg.transitionMinutes || 15) * 60000;
        const pollMs = Math.max(5, cfg.pollSeconds || 60) * 1000;
        const found = transitions(rt.recent, { settleMs: settleMs, windowMs: windowMs, minReadings: 3, maxGapMs: Math.max(3 * pollMs, 300000) });
        for (const s of found) {
            // Only a step whose after-window is complete, once.
            if (s.t <= rt.lastStepT || t < s.t + settleMs + windowMs) continue;
            rt.steps.push(s);
            rt.lastStepT = s.t;
            this.logFor(cfg, rt, 'transitions').append(s);
            logger.verbose(`Modbus level sensor ${cfg.name || cfg.id}: '${s.from}' -> '${s.to}' moved the level ${s.deltaMm} mm`);
        }
        const keepFrom = t - Math.max(1, cfg.offsetDays || 30) * 86400000;
        while (rt.steps.length && rt.steps[0].t < keepFrom) rt.steps.shift();
    }
    public referenceFor(cfg: ModbusSensor, rt: SensorRuntime): string { return typeof cfg.refSignature === 'string' ? cfg.refSignature : commonSignature(rt.recent); }
    private offsetFor(cfg: ModbusSensor, rt: SensorRuntime, sig: string): Offset {
        const ref = this.referenceFor(cfg, rt);
        if (typeof ref !== 'string') return undefined;
        return offsets(rt.steps, ref)[sig];
    }
    public offsetsOf(id: number) {
        const cfg = sys.modbusSensors.find(s => s.id === id), rt = this._rt.get(id);
        if (!cfg || !rt || cfg.type !== 'level') throw new EquipmentNotFoundError(`Level sensor ${id} not found`, 'modbusSensor');
        const ref = this.referenceFor(cfg, rt);
        return { ref: ref, refIsSet: typeof cfg.refSignature === 'string', current: rt.sig, offsets: typeof ref === 'string' ? offsets(rt.steps, ref) : {}, transitions: rt.steps.length };
    }
    private armSchedule(cfg: ModbusSensor, rt: SensorRuntime) {
        if (rt.sessionTimer) { clearTimeout(rt.sessionTimer); rt.sessionTimer = null; }
        const minutes = parseTimes(cfg.schedule ? cfg.schedule.times : []);
        const at = nextScheduled(Date.now(), minutes);
        if (!at || !this._started) return;
        rt.sessionTimer = setTimeout(() => {
            rt.sessionTimer = null;
            const c = sys.modbusSensors.find(s => s.id === cfg.id);
            if (c && c.isActive) { this.startSession(c.id); this.armSchedule(c, rt); }
        }, Math.min(at - Date.now(), 2 ** 31 - 1));
        if (rt.sessionTimer.unref) rt.sessionTimer.unref();
    }
    // Starts a reading session now (scheduled, or asked for through the API).
    public startSession(id: number) {
        const cfg = sys.modbusSensors.find(s => s.id === id), rt = this._rt.get(id);
        if (!cfg || !rt || cfg.type !== 'level') throw new EquipmentNotFoundError(`Level sensor ${id} not found`, 'modbusSensor');
        if (rt.session) return;
        rt.session = { start: Date.now(), samples: [], sig: undefined };
        const ss = state.modbusSensors.getItemById(id, true);
        ss.sessionActive = true;
        state.emitEquipmentChanges();
        const p = this._pollers.get(cfg.portId || 0);
        if (p) p.reschedule(`sensor${id}`, 0);
    }
    private sessionReading(cfg: ModbusSensor, rt: SensorRuntime, ss: ModbusSensorState, t: number, distanceMm: number, settled: boolean) {
        const sch = cfg.schedule || { times: [], samples: 10, sampleSeconds: 6, maxWaitMinutes: 60 };
        const s = rt.session;
        if (settled) {
            if (s.sig !== rt.sig) { s.sig = rt.sig; s.samples = []; }   // the equipment changed: start over in the new state
            s.samples.push(distanceMm);
        }
        const want = Math.max(3, sch.samples || 10);
        const timedOut = t - s.start > Math.max(1, sch.maxWaitMinutes || 60) * 60000;
        if (s.samples.length < want && !timedOut) return;
        rt.session = undefined;
        ss.sessionActive = false;
        if (s.samples.length < 3) {
            const rec = { t: t, start: s.start, failed: 'the equipment did not stay settled long enough', sig: rt.sig };
            this.logFor(cfg, rt, 'sessions').append(rec);
            rt.sessions.push(rec);
            ss.lastSession = rec;
            logger.info(`Modbus level sensor ${cfg.name || cfg.id}: scheduled reading not taken (${rec.failed})`);
            return;
        }
        // Summarised in level mm (higher water = smaller distance), then put in the sensor's units when the mark is set.
        const ref = this.referenceFor(cfg, rt);
        const off = this.offsetFor(cfg, rt, s.sig);
        const sum: LevelSession = summarizeSession(t, s.sig, s.samples.map(d => -d), off, ref);
        const rec: any = Object.assign({ start: s.start }, sum);
        if (typeof cfg.zeroDistanceMm === 'number') {
            rec.level = levelInUnits(-sum.mm, cfg.zeroDistanceMm, cfg.units);
            if (typeof sum.refMm === 'number') rec.refLevel = levelInUnits(-sum.refMm, cfg.zeroDistanceMm, cfg.units);
            rec.units = cfg.units === 'mm' ? 'mm' : 'in';
        }
        this.logFor(cfg, rt, 'sessions').append(rec);
        rt.sessions.push(rec);
        ss.lastSession = rec;
        logger.info(`Modbus level sensor ${cfg.name || cfg.id}: scheduled reading ${rec.level !== undefined ? rec.level + ' ' + rec.units : -sum.mm + ' mm distance'} (${sum.n} readings, '${s.sig}')`);
    }

    // ---- Files
    public async flushAsync() {
        for (const rt of this._rt.values()) for (const l of Object.values(rt.logs)) await l.flushAsync();
    }
    public async pruneAsync() {
        for (const rt of this._rt.values()) for (const l of Object.values(rt.logs)) await l.pruneAsync();
    }
    public async historyAsync(id: number, kind: string, from: number, to: number): Promise<any[]> {
        const cfg = sys.modbusSensors.find(s => s.id === id), rt = this._rt.get(id);
        if (!cfg || !rt) throw new EquipmentNotFoundError(`Modbus sensor ${id} not found`, 'modbusSensor');
        const kinds = cfg.type === 'uv' ? ['raw', 'hourly'] : ['raw', 'hourly', 'sessions', 'transitions'];
        if (!kinds.includes(kind)) throw new InvalidEquipmentDataError(`History kind must be one of ${kinds.join(', ')}`, 'modbusSensor', kind);
        return this.logFor(cfg, rt, kind).readAsync(from, to);
    }

    // ---- Configuration
    public async setSensorAsync(data: any): Promise<ModbusSensor> {
        let id = typeof data.id !== 'undefined' ? parseInt(data.id, 10) : undefined;
        const isAdd = typeof id === 'undefined' || isNaN(id) || id <= 0 || typeof sys.modbusSensors.find(s => s.id === id) === 'undefined';
        if (isAdd && (typeof id === 'undefined' || isNaN(id) || id <= 0)) id = sys.modbusSensors.getMaxId(false, 0) + 1;
        const cur = sys.modbusSensors.find(s => s.id === id);
        const type = typeof data.type !== 'undefined' ? String(data.type) : cur ? cur.type : undefined;
        if (!SENSOR_TYPES.includes(type as any)) throw new InvalidEquipmentDataError(`Sensor type must be one of ${SENSOR_TYPES.join(', ')}`, 'modbusSensor', data.type);
        const int = (v: any, name: string, min: number, max: number, def: number) => {
            if (typeof v === 'undefined' || v === null || v === '') return def;
            const n = Number(v);
            if (!isFinite(n) || n < min || n > max) throw new InvalidEquipmentDataError(`${name} must be ${min} to ${max}`, 'modbusSensor', v);
            return n;
        };
        const info = TYPE_INFO[type];
        const address = int(data.address, 'Address', 1, 247, cur ? cur.address : info.defaultAddress);
        const portId = int(data.portId, 'Port', 0, 99, cur ? cur.portId : 0);
        const clash = sys.modbusSensors.find(s => s.id !== id && (s.portId || 0) === portId && s.address === address);
        if (clash) throw new InvalidEquipmentDataError(`Sensor ${clash.id} (${clash.name}) already uses address ${address} on port ${portId}`, 'modbusSensor', address);
        if (!isAdd && cur.type !== type) throw new InvalidEquipmentDataError(`A sensor's type cannot be changed; add a new sensor instead`, 'modbusSensor', type);
        const s = sys.modbusSensors.getItemById(id, true, { id: id, type: type });
        s.type = type;
        s.name = typeof data.name !== 'undefined' && String(data.name).trim() ? String(data.name).trim() : (s.name || info.label);
        s.address = address;
        s.portId = portId;
        if (typeof data.isActive !== 'undefined') s.isActive = data.isActive === true || data.isActive === 'true';
        if (typeof data.simulate !== 'undefined') s.simulate = data.simulate === true || data.simulate === 'true';
        s.pollSeconds = int(data.pollSeconds, 'Poll seconds', 5, 3600, s.pollSeconds || info.defaultPollSeconds);
        s.timeoutMs = int(data.timeoutMs, 'Timeout ms', 100, 10000, s.timeoutMs || info.timeoutMs);
        s.retries = int(data.retries, 'Retries', 0, 5, s.retries);
        s.faultAfter = int(data.faultAfter, 'Fault after', 1, 100, s.faultAfter);
        s.keepDays = int(data.keepDays, 'Keep days', 0, 3650, s.keepDays);
        if (type === 'uv') s.avgMinutes = int(data.avgMinutes, 'Average minutes', 1, 240, s.avgMinutes || 20);
        if (type === 'level') {
            if (typeof data.register !== 'undefined') {
                if (data.register !== 'filtered' && data.register !== 'realtime') throw new InvalidEquipmentDataError(`Register must be filtered or realtime`, 'modbusSensor', data.register);
                s.register = data.register;
            }
            if (typeof data.units !== 'undefined') {
                if (data.units !== 'in' && data.units !== 'mm') throw new InvalidEquipmentDataError(`Units must be in or mm`, 'modbusSensor', data.units);
                s.units = data.units;
            }
            if (typeof data.zeroDistanceMm !== 'undefined') s.zeroDistanceMm = data.zeroDistanceMm === null || data.zeroDistanceMm === '' ? undefined : int(data.zeroDistanceMm, 'Zero distance mm', 0, 10000, undefined);
            s.settleMinutes = int(data.settleMinutes, 'Settle minutes', 0, 240, s.settleMinutes);
            s.tempEvery = int(data.tempEvery, 'Temperature every', 0, 1000, s.tempEvery);
            s.transitionMinutes = int(data.transitionMinutes, 'Transition minutes', 1, 240, s.transitionMinutes);
            s.offsetDays = int(data.offsetDays, 'Offset days', 1, 365, s.offsetDays);
            if (typeof data.refSignature !== 'undefined') s.refSignature = data.refSignature === null ? undefined : String(data.refSignature);
            if (typeof data.tagCircuits !== 'undefined') s.tagCircuits = Array.isArray(data.tagCircuits) ? data.tagCircuits : [];
            if (typeof data.schedule !== 'undefined' && data.schedule) {
                const cs = s.schedule || { times: [], samples: 10, sampleSeconds: 6, maxWaitMinutes: 60 };
                const times = typeof data.schedule.times !== 'undefined' ? (Array.isArray(data.schedule.times) ? data.schedule.times : String(data.schedule.times).split(',')) : cs.times;
                const good = parseTimes(times);
                if (good.length !== times.filter(x => String(x).trim()).length) throw new InvalidEquipmentDataError(`Schedule times must be HH:MM`, 'modbusSensor', data.schedule.times);
                s.schedule = {
                    times: good.map(m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`),
                    samples: int(data.schedule.samples, 'Samples', 3, 100, cs.samples),
                    sampleSeconds: int(data.schedule.sampleSeconds, 'Sample seconds', 2, 600, cs.sampleSeconds),
                    maxWaitMinutes: int(data.schedule.maxWaitMinutes, 'Wait minutes', 1, 720, cs.maxWaitMinutes)
                };
            }
        }
        if (cfg_portWarning(portId)) logger.warn(`Modbus sensor ${s.name}: RS485 port ${portId} is not configured yet`);
        await this.syncAsync();
        return s;
    }
    public async deleteSensorAsync(data: any): Promise<ModbusSensor> {
        const id = parseInt(data.id, 10);
        const s = sys.modbusSensors.find(x => x.id === id);
        if (!s) throw new EquipmentNotFoundError(`Modbus sensor ${data.id} not found`, 'modbusSensor');
        sys.modbusSensors.removeItemById(id);
        state.modbusSensors.removeItemById(id);
        await this.syncAsync();
        return s;
    }
    // Sets the mark: the zero distance that makes the current reading `level` (in the sensor's units).
    public async setLevelMarkAsync(id: number, level: number): Promise<ModbusSensor> {
        const cfg = sys.modbusSensors.find(s => s.id === id);
        if (!cfg || cfg.type !== 'level') throw new EquipmentNotFoundError(`Level sensor ${id} not found`, 'modbusSensor');
        const ss = state.modbusSensors.getItemById(id);
        if (!ss || typeof ss.distanceMm !== 'number' || ss.fault) throw new InvalidEquipmentDataError(`Level sensor ${id} has no current reading`, 'modbusSensor', id);
        if (!isFinite(level) || Math.abs(level * (cfg.units === 'mm' ? 1 : MM_PER_IN)) > 2000) throw new InvalidEquipmentDataError(`Level ${level} is not plausible`, 'modbusSensor', level);
        cfg.zeroDistanceMm = zeroFromLevel(ss.distanceMm, level, cfg.units);
        ss.value = levelInUnits(ss.distanceMm, cfg.zeroDistanceMm, cfg.units);
        state.emitEquipmentChanges();
        return cfg;
    }
    public getOptions() {
        const ports = conn.rs485Ports.map(p => ({ portId: p.portId, rs485Port: (p as any)._cfg ? (p as any)._cfg.rs485Port : undefined, isOpen: p.isOpen, mock: p.mock }));
        return { types: TYPE_INFO, ports: ports, sensors: sys.modbusSensors.get() };
    }

    // ---- Backup and restore (called from SystemCommands.validateRestore and restore)
    public validateRestore(rest: { poolConfig: any, poolState: any }) {
        const ctx = { errors: [], warnings: [], add: [], update: [], remove: [] };
        const list = rest && rest.poolConfig ? rest.poolConfig.modbusSensors : undefined;
        // A backup from before this feature has no section: leave the current sensors alone.
        if (!Array.isArray(list)) return ctx;
        for (const r of list) {
            const c = sys.modbusSensors.find(s => s.id === r.id);
            if (!c) ctx.add.push(r);
            else if (JSON.stringify(c.get()) !== JSON.stringify(r)) ctx.update.push(r);
        }
        for (let i = 0; i < sys.modbusSensors.length; i++) {
            const c = sys.modbusSensors.getItemByIndex(i);
            if (!list.find(r => r.id === c.id)) ctx.remove.push(c.get(true));
        }
        return ctx;
    }
    public async restore(rest: { poolConfig: any, poolState: any }, ctx: any, res: { addModuleSuccess: (n: string, m: string) => any, addModuleError: (n: string, m: string) => any }): Promise<boolean> {
        try {
            const c = ctx && ctx.modbusSensors ? ctx.modbusSensors : this.validateRestore(rest);
            for (const r of c.remove) {
                try { sys.modbusSensors.removeItemById(r.id); state.modbusSensors.removeItemById(r.id); res.addModuleSuccess('modbusSensor', `Remove: ${r.id}-${r.name}`); }
                catch (err) { res.addModuleError('modbusSensor', `Remove: ${r.id}-${r.name}: ${err.message}`); }
            }
            for (const r of c.update.concat(c.add)) {
                try {
                    // The whole item is put back, so settings this version does not know about survive too.
                    const s = sys.modbusSensors.getItemById(r.id, true, { id: r.id, type: r.type });
                    s.set(r);
                    res.addModuleSuccess('modbusSensor', `${c.add.includes(r) ? 'Add' : 'Update'}: ${r.id}-${r.name}`);
                } catch (err) { res.addModuleError('modbusSensor', `Restore: ${r.id}-${r.name}: ${err.message}`); }
            }
            await this.syncAsync();
            return true;
        } catch (err) { logger.error(`Error restoring Modbus sensors: ${err.message}`); res.addModuleError('system', `Error restoring Modbus sensors: ${err.message}`); return false; }
    }
}
function cfg_portWarning(portId: number): boolean { return typeof conn.findPortById(portId) === 'undefined'; }

export const modbusSensors = new ModbusSensorManager();
