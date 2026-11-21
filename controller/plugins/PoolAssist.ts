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
import type { HostApi, PumpHourIn, TempHourIn, WeatherHourIn } from './HostApi';
import { PluginHost } from './PluginHost';

export const POOL_ASSIST = 'pool-assist';

// The three hourly sources web/services/state/State.ts registers at start-up (weather log, water temperature, pump hours).
const sources: { weatherHours?: (a: number, b: number) => WeatherHourIn[]; waterTempHours?: (a: number, b: number) => TempHourIn[]; pumpHours?: (a: number, b: number) => PumpHourIn[] } = {};
export function setPoolAssistSources(s: typeof sources) { Object.assign(sources, s); }

const num = (x: any) => typeof x === 'number' && isFinite(x) ? x : undefined;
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
            pumpHours: sources.pumpHours
        },
        shared: { cellUsageSince: cellUsageSince, cycleConduction: cycleConduction, pctAtFromHours: pctAtFromHours, mergeSwgEntries: mergeSwgEntries, bandDecision: bandDecision }
    };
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
