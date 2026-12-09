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

// The Pool Assist plugin (the SWG Assist Model Bench, packages/pool-assist) as njsPC hosts it: the njsPC side of its API (what it may read, the
// functions it shares with SWG Assist), the host that loads it, and its routes:
//   /state/autoSwg/bench*, /config/autoSwg/bench   the plugin's own routes (503 while it is not loaded)
//   GET  /app/plugins/pool-assist                  what is loaded, its status, the event loop's delay, failures
//   POST /app/plugins/pool-assist/reload?use=incoming|prev|current[&force=1]   needs header x-plugin-token (config.json plugins.pool-assist.token)
// Settings in config.json: plugins.pool-assist { enabled (default true when a bundle is there), token }.
import * as express from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../../config/Config';
import { logger } from '../../logger/Logger';
import { sys } from '../Equipment';
import { state } from '../State';
import * as PoolMathArchive from '../PoolMathArchive';
import { readAutoSwgHistory, toLocalSwgEntries } from '../AutoSwgHistory';
import { projectionLog } from '../AutoSwgProjection';
import { chlorinatorLog } from '../ChlorinatorLog';
import { chlorinatorPowerLog } from '../ChlorinatorPowerLog';
import { firstChlorinatorId } from '../ChlorinatorLogService';
import { cellUsageSince, cycleConduction, mergeSwgEntries, pctAtFromHours } from '../ChlorinatorUsage';
import { bandDecision } from '../SwgAssistBand';
import { saltHistory } from '../AutoSwgSaltHistory';
import type { CleanTestsFn, ConditionsEventIn, ConditionsHourIn, FcProjection, HostApi, ProjectionPoint, PumpHourIn, SensorHourIn, SwgAssistProjectorFn, TempHourIn, WeatherHourIn } from './HostApi';
import { conditionsLineVersion, sensorHistory } from '../SensorHistory';
import { PluginHost } from './PluginHost';
import { capabilities, CapabilityRegistry } from './Registry';

export const POOL_ASSIST = 'pool-assist';

// The three hourly sources web/services/state/State.ts registers at start-up (weather log, water temperature, pump hours).
const sources: { weatherHours?: (a: number, b: number) => WeatherHourIn[]; waterTempHours?: (a: number, b: number) => TempHourIn[]; pumpHours?: (a: number, b: number) => PumpHourIn[]; sensorHours?: (a: number, b: number) => SensorHourIn[];
    swgAssistProjector?: () => SwgAssistProjectorFn;          // and SWG Assist's own calculation as of a past moment (State.ts swgAssistProjector)
    cleanTests?: CleanTestsFn;                               // SWG Assist's cleaned tests as known at a moment (State.ts swgAssistCleanTests)
    // the level sensor (controller/modbusSensors, set in app.ts): why it cannot be used (or true), one value a day, the hourly medians
    levelReady?: () => true | string; levelDaily?: (from: number, to: number) => any[]; levelHours?: (from: number, to: number) => any[] } = {};
export function setPoolAssistSources(s: typeof sources) { Object.assign(sources, s); }

const num = (x: any) => typeof x === 'number' && isFinite(x) ? x : undefined;
// The conditions log for the plugin (host API 1.3): each line as written, copied, with v (1 for a line from before v).
export function conditionsHours(from: number, to: number): ConditionsHourIn[] {
    return sensorHistory.hours(from, to).map(r => Object.assign({}, r, { v: conditionsLineVersion(r) }) as ConditionsHourIn);
}
export function conditionsEvents(from: number, to: number, withBackfill: boolean = true): ConditionsEventIn[] {
    return sensorHistory.events(from, to, withBackfill !== false).map(e => Object.assign({}, e, { v: conditionsLineVersion(e) }) as ConditionsEventIn);
}
const bool = (x: any) => typeof x === 'boolean' ? x : undefined;

// What the plugin may read of njsPC, and the functions it shares with SWG Assist (design F9-F11). Config is a fresh snapshot at each call.
export function poolAssistNjs(): Pick<HostApi, 'config' | 'data' | 'shared'> {
    return {
        config: {
            autoSwg: () => {
                const c: any = sys.autoSwg;
                return {
                    gallons: num(c.gallons) || 0, chlorinatorId: num(c.chlorinatorId), swgLbsPerDay: num(c.swgLbsPerDay) || 0,
                    creditChlorineAdditions: bool(c.creditChlorineAdditions), shareCode: !!c.shareCode,
                    fcLow: num(c.fcLow), fcHigh: num(c.fcHigh), windowDays: num(c.windowDays), projectionWeight: num(c.projectionWeight),
                    bandBiasPerDay: num(c.bandBiasPerDay), overshootPpmPerDay: num(c.overshootPpmPerDay),
                    bandPeakCap: bool(c.bandPeakCap), bandIntegral: bool(c.bandIntegral), bandScaledBias: bool(c.bandScaledBias)
                };
            },
            chlorinator: (id?: number) => {
                const want = typeof id === 'number' ? id : firstChlorinatorId();
                const c: any = typeof want === 'number' ? sys.chlorinators.find(x => x.id === want) : undefined;
                if (!c) return undefined;
                return { id: c.id, cellLbsPerDay: num(c.cellLbsPerDay) || 0, cycleHours: num(c.cycleHours) || 0, cycleRestartsOnPower: !!c.cycleRestartsOnPower, burstFirst: c.burstFirst !== false };
            },
            firstChlorinatorId: () => firstChlorinatorId(),
            location: () => { const l: any = sys.general && sys.general.location; return { latitude: l ? num(l.latitude) : undefined, longitude: l ? num(l.longitude) : undefined }; },
            poolMathGallons: () => { const p: any = sys.poolMath; return p ? num(p.gallons) || 0 : 0; }
        },
        data: {
            poolMathEntries: () => (PoolMathArchive.readPoolMathArchive().entries || []).slice(),
            fcReadings: () => PoolMathArchive.archivedFcReadings(),
            cyaReadings: () => PoolMathArchive.archivedCyaReadings(),
            stabilizerAdditions: (g?: number) => PoolMathArchive.archivedStabilizerAdditions(g),
            saltAdditions: () => PoolMathArchive.archivedSaltAdditions(),
            saltAdditionPpm: (p: number, g: number) => PoolMathArchive.saltAdditionPpm(p, g),
            chlorineAdditions: () => PoolMathArchive.archivedChlorineAdditions(),
            swgEvents: () => PoolMathArchive.archivedSwgEvents(),
            swgHistory: () => readAutoSwgHistory(),
            toLocalSwgEntries: (r: any[]) => toLocalSwgEntries(r),
            projectionPoints: (days: number) => projectionLog.read(days),
            chlorinatorOutputHours: (days: number, now: number, id: number, firstId?: number) => chlorinatorLog.read(days, now, id, firstId),
            chlorinatorPowerEvents: (days: number, now: number, id: number) => chlorinatorPowerLog.read(days, now, id),
            saltDaily: (days: number) => saltHistory.daily(days),
            weatherHours: sources.weatherHours,
            waterTempHours: sources.waterTempHours,
            pumpHours: sources.pumpHours,
            sensorHours: sources.sensorHours,
            conditionsHours: (from: number, to: number) => conditionsHours(from, to),
            conditionsEvents: (from: number, to: number, withBackfill?: boolean) => conditionsEvents(from, to, withBackfill)
        },
        shared: { cellUsageSince: cellUsageSince, cycleConduction: cycleConduction, pctAtFromHours: pctAtFromHours, mergeSwgEntries: mergeSwgEntries, bandDecision: bandDecision,
            swgAssistProjector: () => sources.swgAssistProjector ? sources.swgAssistProjector() : undefined,
            cleanTests: (asOf: number) => sources.cleanTests ? sources.cleanTests(asOf) : Promise.resolve(undefined) }
    };
}

// njsPC's own capabilities (design section 14): the sources it reads, its built-in FC projection (the model SWG Assist runs today) and SWG Assist
// itself, the one controller. Readiness is checked at each query, so a share code or a chlorinator added later makes them available. The
// implementations are the same functions the host API's data group gives.
export const NJSPC_OWNER = 'njsPC';
export function registerNjsCapabilities(reg: CapabilityRegistry = capabilities) {
    const njs = () => poolAssistNjs();
    const loc = () => { const l = njs().config.location(); return typeof l.latitude === 'number' && typeof l.longitude === 'number'; };
    const chlor = () => typeof firstChlorinatorId() === 'number' ? true : 'no chlorinator is set up';
    // a share code, or an archive file with something in it (checked without reading it: this runs at every registry query)
    const poolMath = () => {
        try {
            if ((sys.autoSwg as any).shareCode) return true;
            const f = path.join(process.cwd(), 'data', 'poolMathArchive.json');
            return fs.existsSync(f) && fs.statSync(f).size > 20 ? true : 'no PoolMath share code and no archived tests';
        }
        catch (err) { return 'the PoolMath archive could not be checked'; }
    };
    const add = (d: any) => { const err = reg.provide(NJSPC_OWNER, d); if (err) logger.warn(`Capabilities: ${err}`); };
    add({
        id: 'source.poolmath.log', kind: 'source', version: '1.0', label: 'PoolMath tests and additions (the archive)', ready: poolMath,
        impl: {
            entries: () => njs().data.poolMathEntries(), fcReadings: () => njs().data.fcReadings(), cyaReadings: () => njs().data.cyaReadings(),
            stabilizerAdditions: (g?: number) => njs().data.stabilizerAdditions(g), saltAdditions: () => njs().data.saltAdditions(),
            saltAdditionPpm: (p: number, g: number) => njs().data.saltAdditionPpm(p, g),
            chlorineAdditions: () => njs().data.chlorineAdditions(), swgEvents: () => njs().data.swgEvents()
        }
    });
    add({ id: 'source.location', kind: 'source', version: '1.0', label: "The pool's latitude and longitude", ready: () => loc() ? true : 'no location in General settings', impl: { get: () => njs().config.location() } });
    add({
        id: 'source.weather.hours', kind: 'source', version: '1.0', label: 'The weather log, hourly', needs: [{ id: 'source.location', version: '1.0' }],
        ready: () => sources.weatherHours ? true : 'this build has no weather log', impl: { hours: (a: number, b: number) => sources.weatherHours ? sources.weatherHours(a, b) : [] }
    });
    add({ id: 'source.solarTemp.hours', kind: 'source', version: '1.0', label: 'The solar sensor and the air sensor, hourly', ready: () => sources.sensorHours ? true : 'no solar sensor source', impl: { hours: (a: number, b: number) => sources.sensorHours ? sources.sensorHours(a, b) : [] } });
    add({ id: 'source.waterTemp.hours', kind: 'source', version: '1.0', label: 'The water temperature, hourly', ready: () => sources.waterTempHours ? true : 'no water temperature source', impl: { hours: (a: number, b: number) => sources.waterTempHours ? sources.waterTempHours(a, b) : [] } });
    add({ id: 'source.pump.hours', kind: 'source', version: '1.0', label: 'Pump run time, hourly', ready: () => sources.pumpHours ? true : 'no pump run log', impl: { hours: (a: number, b: number) => sources.pumpHours ? sources.pumpHours(a, b) : [] } });
    add({
        id: 'source.chlorinator.log', kind: 'source', version: '1.0', label: 'The chlorinator\'s output and power log', ready: chlor,
        impl: {
            firstId: () => firstChlorinatorId(),
            outputHours: (days: number, now: number, id: number, firstId?: number) => njs().data.chlorinatorOutputHours(days, now, id, firstId),
            powerEvents: (days: number, now: number, id: number) => njs().data.chlorinatorPowerEvents(days, now, id)
        }
    });
    add({ id: 'source.salt.daily', kind: 'source', version: '1.0', label: 'The cell\'s salt reading, daily', ready: chlor, impl: { daily: (days: number) => njs().data.saltDaily(days) } });
    // The ultrasonic level sensor (controller/modbusSensors), against the same mark as the water log's manual 'level' readings (inches, +
    // above it). daily: one value per local day from the scheduled readings, { t, date, level, refLevel?, units, n, spreadMm, sig }, refLevel
    // being corrected to the reference pump and valve state; hours: the hourly medians of settled readings. The pool UV sensor needs no
    // source of its own: it is in source.weather.hours (poolUv, poolUvDose).
    add({
        id: 'source.level.daily', kind: 'source', version: '1.0', label: 'The water level sensor (one scheduled reading a day, against your mark)',
        ready: () => sources.levelReady ? sources.levelReady() : 'this build has no level sensor support',
        impl: { daily: (a: number, b: number) => sources.levelDaily ? sources.levelDaily(a, b) : [], hours: (a: number, b: number) => sources.levelHours ? sources.levelHours(a, b) : [] }
    });
    add({ id: 'source.swg.history', kind: 'source', version: '1.0', label: 'SWG Assist\'s decisions', impl: { records: () => njs().data.swgHistory(), toLocal: (r: any[]) => njs().data.toLocalSwgEntries(r) } });
    add({
        id: 'model.fc.swgAssist', kind: 'model', version: '1.0', label: 'SWG Assist\'s built-in FC projection',
        needs: [{ id: 'source.poolmath.log', version: '1.0' }, { id: 'source.chlorinator.log', version: '1.0', optional: true }],
        impl: {
            label: 'SWG Assist (built-in)',
            points: (days: number) => njs().data.projectionPoints(days),
            runs: (from: number, to: number) => projectionRuns(njs().data.projectionPoints(Math.ceil((Date.now() - from) / 86400000) + 1), from, to),
            latest: (asOf: number = Date.now()) => projectionRuns(njs().data.projectionPoints(10), -Infinity, asOf).slice(-1)[0]
        }
    });
    add({
        id: 'controller.swg.assist', kind: 'controller', version: '1.0', label: 'SWG Assist (range control)',
        needs: [{ id: 'model.fc.swgAssist', version: '1.0' }, { id: 'source.chlorinator.log', version: '1.0' }],
        ready: () => (sys.autoSwg as any).enabled ? true : 'SWG Assist is off', impl: {}
    });
}

// SWG Assist's logged projection points as runs (the FC model contract): each run's lead, after, hourly and reading points, in time order, are the
// line it drew (AutoSwgProjection.ts header). The run starts at its first lead point (the test it came from) when it has one.
export function projectionRuns(points: ProjectionPoint[], from: number = -Infinity, to: number = Infinity): FcProjection[] {
    const by = new Map<number, ProjectionPoint[]>();
    for (const p of points) {
        if (p.kind === 'before' || !(p.run >= from && p.run <= to)) continue;
        const l = by.get(p.run); if (l) l.push(p); else by.set(p.run, [p]);
    }
    return Array.from(by.keys()).sort((a, b) => a - b).map(run => {
        const pts = (by.get(run) as ProjectionPoint[]).slice().sort((a, b) => a.t - b.t);
        const lead = pts.find(p => p.kind === 'lead');
        return { model: 'model.fc.swgAssist', run: run, start: lead ? { t: lead.t, fc: lead.fc } : undefined, points: pts.map(p => ({ t: p.t, fc: p.fc })) };
    });
}

function historyRegistry(): any {
    try { const h = require('../History'); return h && h.historyRegistry; }
    catch (err) { return undefined; }
}

function hostVersion(): string { try { return require(path.join(process.cwd(), 'package.json')).version; } catch (err) { return '?'; } }

export const poolAssistHost = new PluginHost({
    name: POOL_ASSIST,
    baseDir: path.join(process.cwd(), 'plugins', POOL_ASSIST),
    dataDir: path.join(process.cwd(), 'data'),
    // looked up at each call: njsPC's modules load in a circle, and the logger may not exist yet when this file is first loaded
    logger: { error: m => logger.error(m), warn: m => logger.warn(m), info: m => logger.info(m), verbose: m => logger.verbose(m), debug: m => logger.debug(m) },
    hostVersion: hostVersion(),
    settings: () => config.getSection(`plugins.${POOL_ASSIST}`, {}) || {},
    njs: poolAssistNjs,
    advice: {
        get: kind => kind === 'cya' ? state.autoSwg.benchCyaAdvice : state.autoSwg.benchAcidAdvice,
        set: (kind, v) => {
            if (kind === 'cya') state.autoSwg.benchCyaAdvice = v; else state.autoSwg.benchAcidAdvice = v;
            state.autoSwg.emitEquipmentChange();
        }
    },
    historyRegistry: historyRegistry,
    newRouter: () => express.Router()
});

// The host's own routes (status and reload); the plugin's prefixes are mounted where its routes have always been (see State.ts and Config.ts).
export function initPoolAssistRoutes(app: express.Application) {
    // every capability njsPC and the plugins registered, with whether it is available and why not
    app.get('/app/plugins/capabilities', (req, res, next) => {
        try { return res.status(200).send({ owners: capabilities.owners(), capabilities: capabilities.list() }); } catch (err) { next(err); }
    });
    app.get(`/app/plugins/${POOL_ASSIST}`, (req, res, next) => {
        try { return res.status(200).send(poolAssistHost.status()); } catch (err) { next(err); }
    });
    app.post(`/app/plugins/${POOL_ASSIST}/reload`, async (req, res, next) => {
        try {
            const t = poolAssistHost.tokenOk(req.headers['x-plugin-token']);
            if (!t.ok) return res.status(403).send({ ok: false, error: t.error });
            const q = String(req.query.use || 'incoming');
            const use = q === 'prev' || q === 'current' ? q : 'incoming';
            const r = await poolAssistHost.reload(use, String(req.query.force) === '1');
            return res.status(r.ok ? 200 : 409).send(Object.assign(r, { status: poolAssistHost.status() }));
        } catch (err) { next(err); }
    });
}
