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

// What njsPC gives a plugin (upstream-drafts/pool-assist-plugin-design.md section 3). TYPES ONLY: a plugin imports this file with `import type`, so
// nothing of njsPC ends up in its bundle. Every import below is a type import for the same reason.
//
// Versioning: API_VERSION is major.minor. A plugin states the version it was built against; the host refuses another major, or a higher minor.
// Adding to the API is a minor bump; changing or removing anything is a major bump.

import type { ChlorinatorOutputHour } from '../ChlorinatorLog';
import type { PoolMathArchiveEntry } from '../PoolMathArchive';
import type { CapabilityDecl, CapabilityStatus } from './Registry';
export type { CapabilityDecl, CapabilityKind, CapabilityNeed, CapabilityNeedStatus, CapabilityStatus } from './Registry';

// Shapes copied from njsPC (kept here so the plugin's type check does not pull in SWG Assist's service and through it the web server):
// AutoSwgProjection.ProjectionPoint, AutoSwgService.LocalSwgEntry, AutoSwgSaltHistory.SaltDay. AutoSwgHistory's records are passed through as they are.
export interface ProjectionPoint { t: number; fc: number; kind: 'after' | 'before' | 'reading' | 'hourly' | 'lead'; run: number; tf?: number; td?: number; }
export interface LocalSwgEntry { ts: string; ppmPerDay: number; hrs: number; pct: number; kind?: 'auto' | 'manual'; record?: any; }
export interface SaltDay { date: string; median: number; min: number; max: number; count: number; }
export type AutoSwgHistoryRecord = any;
export interface ChlorinatorPowerEvent { t: string; id: number; on: boolean; }   // ChlorinatorPowerLog's

// The FC model contract (design section 14): every `model.fc.*` capability at 1.0 gives its projections in this shape, so the bench can score any
// of them and SWG Assist could use any of them (Q5). A projection is one run: the line a model drew at one time (`run`, ms), from the reading it
// started at, at least FC_AHEAD hours ahead.
export interface FcProjection {
    model: string;               // the capability id
    variant?: string; version?: number | string;
    run: number;                 // when the projection was made (ms)
    start?: { t: number; fc: number };   // the FC reading it started from
    points: { t: number; fc: number }[]; // time order
}
export interface FcProjectionModel {
    label: string;
    runs(from: number, to: number, variant?: string): FcProjection[];   // the runs made in [from, to], oldest first
    latest(asOf?: number, variant?: string): FcProjection | undefined;   // the newest run made at or before asOf (default now)
    // 1.1: what SWG Assist's shadow model reads (controller/SwgAssistShadow.ts, design section 15). Worked out ahead and only read here, so it returns
    // at once; undefined when the model has none.
    controlInput?(asOf: number, variant?: string): ControlInput | undefined;
    // 1.2: what SWG Assist's active model gives it (controller/SwgAssistEstimator.ts): the model works its numbers out now, as of asOf, from what is
    // known now, instead of handing over a run made at an earlier check. SWG Assist waits for it (within a time limit) and falls back without it.
    estimate?(asOf: number, variant?: string): Promise<Estimate>;
    // 1.3: the line of a run that drove SWG Assist, for SWG Assist's projection log (AutoSwgProjection.ts): the FC the run made at `run` (the variant
    // at `version`, its fit frozen then) expects at each of `times`, from the test it started from and through what happened since. Times before
    // that test are left out; a time it cannot work out is left out too (asked again later).
    lineAt?(variant: string, version: number, run: number, times: number[]): Promise<{ t: number; fc: number }[] | { unavailable: string }>;
    // 1.4: estimate() may also give the model's generation (the SWG output it fitted) and trust (how far its FC now has missed the tests, by days
    // since the test). SWG Assist logs both with the check (control.generation, control.trust) and does not use them.
}
// 1.4 (FC model contract): the SWG output a model fitted, as of asOf: ppm per hour at 100%, the share of the rating (outputFactor), the time the fit
// starts from and how many stretches it used.
export interface EstimateGeneration { ppmPerHourAtFull: number; outputFactor: number; fitFrom?: number; n?: number; }
// 1.4: a model's trust table: its misses against the tests by days since the test before (bins), with their median, 90th percentile and spread.
export interface EstimateTrust {
    version: number | string;
    bins: { ageDays: [number, number]; n: number; q50: number; q90: number; sigma: number }[];
    bias?: number; scoredFrom?: number;
}
// SWG Assist's burn and projected FC as of asOf, knowing only the FC tests logged by dataAsOf when given (State.ts swgAssistProjector).
export type SwgAssistProjectorFn = (asOf: number, dataAsOf?: number) => Promise<{ fc: number; burn: number; weight: number; reading: { t: number; fc: number } } | undefined>;
// An estimate (1.2): the control input of a run made for asOf, the variant's version, and the run's line from asOf on; or why the model has none.
export interface Estimate extends Partial<ControlInput> { version?: number; points?: { t: number; fc: number }[]; unavailable?: string; generation?: EstimateGeneration; trust?: EstimateTrust; }
export interface ControlInput {
    run: number;                             // when the model worked it out (ms)
    fromReading: { t: number; fc: number };  // the FC reading it started from
    fcNow: number;                           // its FC at asOf (ppm)
    burnPerDay: number;                      // its burn over the day after the run (ppm per day)
    horizonHours: number;                    // how far ahead the run reaches
    basis: string;                           // which variant and version
}

export const API_VERSION = '1.3';   // 1.1: a declared backup file may drop JSON lines (BackupFileSpec). 1.2: the capability registry. 1.3: the conditions log (data.conditionsHours/conditionsEvents), shared.cleanTests, the /state/conditions/derived mount (GET only)

export interface PluginLogger { error(msg: string): void; warn(msg: string): void; info(msg: string): void; verbose(msg: string): void; debug(msg: string): void; }

// The SWG Assist settings the bench reads (design F9); a fresh copy at each call.
export interface AutoSwgConfigSnapshot {
    gallons: number; chlorinatorId?: number; swgLbsPerDay: number; creditChlorineAdditions?: boolean; shareCode: boolean;
    fcLow?: number; fcHigh?: number; windowDays?: number; projectionWeight?: number; bandBiasPerDay?: number; overshootPpmPerDay?: number;
    bandPeakCap?: boolean; bandIntegral?: boolean; bandScaledBias?: boolean;
}
export interface ChlorinatorConfigSnapshot { id: number; cellLbsPerDay: number; cycleHours: number; cycleRestartsOnPower: boolean; burstFirst: boolean; }

export interface WeatherHourIn { t: number; [k: string]: any; }
export interface TempHourIn { t: number; v: number; }
export interface PumpHourIn { t: number; seconds: number; }
// The solar array sensor (a black sensor beside the collectors, standing in for the array's temperature as if no water flowed through it) and the
// air temperature sensor, an hour: t its start, the means and the array sensor's high, in F; both are right in every state. solarRunSec: the seconds
// a solar heater ran in the hour, from the conditions log or the state changes rebuilt from the solar log; absent when not known.
export interface SensorHourIn { t: number; n?: number; solar?: number; solarHi?: number; air?: number; solarRunSec?: number; }
// 1.3: the conditions log as written (controller/SensorHistory.ts): each line as it is, with v (1 for a line written before v existed). Raw readings
// and state flags only; what they mean for a model is the reader's to work out. Read-only: a copy of each line, but its nested objects are not.
export interface ConditionsHourIn { t: number; v: number; n: number; sec?: number; solar?: number; solarHi?: number; air?: number; temps?: { [sensor: string]: any }; on?: { [state: string]: number }; speed?: { [pump: string]: { [speed: string]: number } }; wh?: { [pump: string]: number }; chlor?: { [id: string]: any }; }
export interface ConditionsEventIn { t: string; v: number; k?: string; on?: boolean; ev?: string; atStart?: boolean; src?: string; [x: string]: any; }
// 1.3: SWG Assist's cleaned tests as known at asOf (controller/SwgAssistTests.ts CleanTest): each FC and CYA test with its flags (anomaly: the
// interval ending at it was left out of the burn average; uncovered: it starts before the SWG record; creditedPpm: liquid chlorine since the test
// before; onStep: on the kit's 0.5 ppm step).
export interface CleanTestIn { t: number; kind: 'fc' | 'cya'; value: number; anomaly?: boolean; uncovered?: boolean; creditedPpm?: number; onStep: boolean; }
export type CleanTestsFn = (asOf: number) => Promise<CleanTestIn[] | undefined>;
// The route prefixes a plugin may mount, and those that answer GET only.
export type MountPrefix = '/state/autoSwg/bench' | '/config/autoSwg/bench' | '/state/conditions/derived';
export const MOUNT_PREFIXES: MountPrefix[] = ['/state/autoSwg/bench', '/config/autoSwg/bench', '/state/conditions/derived'];
export const GET_ONLY_PREFIXES: MountPrefix[] = ['/state/conditions/derived'];

// A History panel source (controller/History.ts HistorySource shape).
export interface PluginHistorySource { id: string; name: string; kinds(): any[]; series(kinds: string[], from: number, to: number): { [kind: string]: any[] }; }

export interface PluginRouter { get(path: string, ...h: any[]): any; put(path: string, ...h: any[]): any; post(path: string, ...h: any[]): any; delete(path: string, ...h: any[]): any; }

export type PluginEvent = 'check' | 'readings';
// A data file for njsPC's backup: a name, or a name and the JSON lines to leave out of the backup (a .jsonl file's rows the plugin can work out
// again, such as replay rows). A restore writes back what the backup holds.
export type BackupFileSpec = string | { name: string; dropLinesWhere?: { field: string; equals: any } };
export type TimerHandle = number;

export interface HostApi {
    apiVersion: string;
    host: { version: string; commit?: string };
    dataDir: string;
    logger: PluginLogger;
    now(): number;

    config: {
        autoSwg(): AutoSwgConfigSnapshot;
        chlorinator(id?: number): ChlorinatorConfigSnapshot | undefined;
        firstChlorinatorId(): number | undefined;
        location(): { latitude?: number; longitude?: number };
        poolMathGallons(): number;
    };

    data: {
        poolMathEntries(): PoolMathArchiveEntry[];
        fcReadings(): { ts: Date; value: number }[];
        cyaReadings(): { ts: Date; value: number }[];
        stabilizerAdditions(gallons?: number): { ts: Date; grams: number; ppm: number }[];
        saltAdditions(): { ts: Date; pounds: number }[];
        saltAdditionPpm(pounds: number, gallons: number): number;
        chlorineAdditions(): { ts: Date; percent: number; ml: number }[];
        swgEvents(): { ts: Date; ppmPerDay: number; hrs: number; pct: number }[];
        swgHistory(): AutoSwgHistoryRecord[];
        toLocalSwgEntries(records: AutoSwgHistoryRecord[]): LocalSwgEntry[];
        projectionPoints(days: number): ProjectionPoint[];
        chlorinatorOutputHours(days: number, now: number, id: number, firstId?: number): ChlorinatorOutputHour[];
        chlorinatorPowerEvents(days: number, now: number, id: number): ChlorinatorPowerEvent[];
        saltDaily(days: number): SaltDay[];
        // the three sources njsPC registered at start-up (undefined when this build has none)
        weatherHours?: (from: number, to: number) => WeatherHourIn[];
        waterTempHours?: (from: number, to: number) => TempHourIn[];
        pumpHours?: (from: number, to: number) => PumpHourIn[];
        sensorHours?: (from: number, to: number) => SensorHourIn[];
        // 1.3: the conditions log lines whose time falls in [from, to), oldest first (events: with the lines rebuilt from older logs unless withBackfill is false)
        conditionsHours?: (from: number, to: number) => ConditionsHourIn[];
        conditionsEvents?: (from: number, to: number, withBackfill?: boolean) => ConditionsEventIn[];
    };

    // njsPC's own functions, so the bench's simulator and credit run the code live control runs (design F11)
    shared: {
        cellUsageSince: typeof import('../ChlorinatorUsage').cellUsageSince;
        cycleConduction: typeof import('../ChlorinatorUsage').cycleConduction;
        pctAtFromHours: typeof import('../ChlorinatorUsage').pctAtFromHours;
        mergeSwgEntries: typeof import('../ChlorinatorUsage').mergeSwgEntries;
        bandDecision: typeof import('../SwgAssistBand').bandDecision;
        // SWG Assist's own calculation as of a past moment (the bench's copy of it, model a, runs this): a projector over one snapshot of the data, or
        // undefined before njsPC has set it up. It takes every setting and input the live check does.
        swgAssistProjector(): SwgAssistProjectorFn | undefined;
        // 1.3: SWG Assist's cleaned test set as known at asOf (the one cleaning control uses), from the data as it is at the call; undefined when it
        // cannot be made (no tests or no SWG record yet). Absent on a host before 1.3.
        cleanTests?: CleanTestsFn;
    };

    // The advice the bench publishes on state.autoSwg (advisory; nothing in pool control reads it). The host emits only on a change.
    publish: { advice(kind: 'cya' | 'acid', value: any): void; currentAdvice(kind: 'cya' | 'acid'): any; };

    history: { register(src: PluginHistorySource): void; };
    routes: { router(): PluginRouter; mount(prefix: MountPrefix, router: PluginRouter): void; };   // 1.3: '/state/conditions/derived' (GET only); any other prefix throws
    events: { on(ev: PluginEvent, fn: (now: number) => void | Promise<void>): void; };
    timers: {
        setTimeout(fn: () => void, ms: number): TimerHandle;
        clear(h: TimerHandle): void;
        // resolves after `ms` on a host timer (the bench's pause between pieces of work)
        sleep(ms: number): Promise<void>;
    };
    net: { httpsGetJson(url: string, opts: { timeoutMs: number; maxBytes?: number; userAgent?: string }): Promise<any>; };
    backup: { declareFiles(files: BackupFileSpec[]): void; };

    // The capability registry (design section 14), shared by njsPC and every plugin. What a plugin provides is withdrawn when it stops; the functions
    // of its implementation are called through the host's guards (a throw counts as the plugin's failure, a stopped plugin's functions return
    // undefined). get() gives an implementation only while the capability is available.
    registry: {
        provide(decl: CapabilityDecl): void;            // throws with the reason when refused
        withdraw(id: string): void;
        get<T = any>(id: string, version: string): T | undefined;
        status(id: string): CapabilityStatus | undefined;
        list(): CapabilityStatus[];
        onChange(fn: () => void): void;
    };
}

// What a plugin bundle exports.
export interface PluginManifest { name: string; version: string; apiVersion: string; commit?: string; builtAt?: string; tested?: boolean; }
export interface PluginStatus { [k: string]: any; }
export interface PluginModule {
    manifest: PluginManifest;
    start(api: HostApi): Promise<void>;
    stop(reason: string): Promise<void>;
    status(): PluginStatus;
}
