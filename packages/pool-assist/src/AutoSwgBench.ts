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

// SWG Assist Model Bench: runs the projection models of AutoSwgBenchModel.ts beside SWG Assist and scores them against each new FC test. It never
// changes the SWG % or anything SWG Assist does: it reads the logs and writes only its own files, next to poolConfig.json:
//   data/autoSwgBench.json          settings: enabled, the pool geometry, the variants (an edit to a variant makes a new version)
//   data/autoSwgBenchFits.jsonl     one line per variant version at each automatic check: the fit it froze then
//   data/autoSwgBenchScores.jsonl   one line per variant version, test, horizon and mode: the projection and the miss
//   data/autoSwgBenchCya.jsonl      the CYA record: each new CYA test (the path's value just before it, the test, how it was taken, the rain k before
//                                   and after, the advice rule in force) and the model-drift result of each check (advice rule 3)
// Rows older than 18 months are dropped. Replay rows (worked out afterwards over the past) carry `replay: true` and are kept apart from live rows.
//
// At each automatic check (onCheck) every variant version is fitted on what is known then. When a new FC test arrives (onReadings) every version
// projects it from the reading before (horizon 'next') and from the one before that ('skip', the weekly-testing case), with the fit it froze at the
// last check before the test (no look-ahead): 'nowcast' with the weather that happened, 'forecast' with only the clear sky and the recent clearness.
// The live projection is scored from SWG Assist's own projected FC at each test (AutoSwgProjection.ts 'reading' points), and its rows follow those
// points when SWG Assist works them out again (syncLiveRows; the first projection is kept in liveWas).
//
// CYA (AutoSwgBenchCya.ts): the path variants use the CYA between tests as it was known at each check. When a new CYA test arrives the path since the
// test before is redrawn to land on it; the scores already recorded are never rewritten, but each score since the test before gets a "revised
// hindcast" (revisedProj, revisedMiss): the same frozen fit with the corrected path, for tuning only. The CYA test advice is set on
// state.autoSwg.benchCyaAdvice (advisory only) after each check and each new reading.
//
// Inputs from modules that are not on this branch (the weather log, the water temperature history, the pump power log) come through sources
// registered at start-up (setBenchWeatherSource and the others); a missing source makes the variants that need it report the input as missing.
// Any failure is logged and skipped; nothing reaches SWG Assist.

import * as fs from 'fs';
import * as path from 'path';
import { abortWork, dataFile, host, isAborting, log as logger, markYield, pause, yieldIfDue } from './host';
import { modelParameters } from './AutoSwgBenchParams';
import {
    builtInProjection, chlorinatorSource, forecastSource, HoursSource, poolMathSource, PoolMathSource, pumpSource as pumpHoursSource, saltSource, swgHistorySource,
    solarTempSource, waterLogSource, waterTempSource as waterTempHoursSource, weatherSource as weatherHoursSource
} from './sources';
import {
    BenchGeometry, BenchHour, BenchPumpHour, BenchSources, BenchTempHour, BenchVariant, BenchWeatherHour, buildHourlyInputs, buildHourlyInputsSteps, chlorinePpm,
    assignTags, CyaSource, EXACT_VARIANT, migrateLiveVariant, moveLiveScores, CyaTest, cyaFor, DAY_MS, DEFAULT_VARIANTS, FcReading, Fit, fitVariant, gapDays, generationBetween, HOUR_MS, inputCoverage, dailyCoverage, InputStarts, inputStarts,
    Interval, intervalsFrom, isTripGap, rowsWithTests, tripSummary, normalizeGeometry, normalizeScoring, pairedDifference, plainRate, poundsToPpm, projectLoss, recentClearness, ScoreFlag, scoreFlags,
    ScoringSettings, scoreSummary, shortNameOf, spanCoverage, syncLiveRows, dilutionLoss, intervalDilution, extendRows, swgPlanAt, plainPath, plainLoss, VARIANT_TAGS, warmSun, windowFc
} from './AutoSwgBenchModel';
import { balanceFactor, gateSensorLevels, meanDepthInches, normalizeWaterSettings, sensorLevelEvents, WaterBalance, WaterCalibration, waterCalibration, WaterEvent, waterLog, WaterSettings } from './AutoSwgBenchWater';
import { levelSource, sourcesAvailable } from './sources';
import { forecastFor, waterTempBefore } from './AutoSwgBenchForecast';
import {
    CyaAddition, CyaAdvice, cyaAdvice, CyaPath, cyaPath, CyaSettings, defaultRainK, DriftCheck, modelDrift, normalizeCyaSettings, pathSamples, pathVsTests, polygonArea,
    tfpSwgFc, WaterTemp, Dilution, waterTempLookup
} from './AutoSwgBenchCya';
import {
    acidAdvice, AcidAdvice, acidChecks, borAt, borateChecks, chAt, ChemContext, chemFromEntries, ChemScoreRow, ChemSettings, chemSummary, csi, csiAt,
    fitPh, normalizeChemSettings, PH_VARIANTS, PhClockIndex, PhFit, phPairs, projectPh, saltAt, scorePhTest, settleAt, taAt, tempAt
} from './AutoSwgBenchChem';
import {
    buildCalendar, dayModels, DEFAULT_SIM_SETTINGS, fitModelPlant, livePath, liveProjector, modelProjector, outcome, plainProjector, Projector, SimData, SimOutcome, SimRhythm, SimSettings,
    simulate, summarizeOutcomes, testsFor
} from './AutoSwgBenchSim';
import { CompareSeries, oneChange, SAME_TESTS_MIN_SHARE, sameTests, VERDICT_MIN_N, VERDICT_P } from './AutoSwgBenchCompare';
import type { CycleContext, SwgEntry } from '../../../controller/ChlorinatorUsage';
import type { ControlInput, Estimate, FcProjection } from '../../../controller/plugins/HostApi';
import type { ChlorinatorOutputHour } from '../../../controller/ChlorinatorLog';

// njsPC's data, through the capability registry (sources.ts): the names the bench has always used. A source that is not available reads as empty.
const pmOr = <T>(f: (p: PoolMathSource) => T, empty: T): T => { const p = poolMathSource(); return p ? f(p) : empty; };
const archivedChlorineAdditions = () => pmOr(p => p.chlorineAdditions(), []);
const archivedCyaReadings = () => pmOr(p => p.cyaReadings(), []);
const archivedFcReadings = () => pmOr(p => p.fcReadings(), []);
const archivedSaltAdditions = () => pmOr(p => p.saltAdditions(), []);
const archivedStabilizerAdditions = (gallons?: number) => pmOr(p => p.stabilizerAdditions(gallons), []);
const archivedSwgEvents = () => pmOr(p => p.swgEvents(), []);
const readPoolMathArchive = () => ({ entries: pmOr(p => p.entries(), []) });
const saltAdditionPpm = (pounds: number, gallons: number) => pmOr(p => p.saltAdditionPpm(pounds, gallons), 0);
const readAutoSwgHistory = () => { const s = swgHistorySource(); return s ? s.records() || [] : []; };
const toLocalSwgEntries = (records: any[]) => { const s = swgHistorySource(); return s ? s.toLocal(records) || [] : []; };
const projectionLog = { read: (days: number) => { const m = builtInProjection(); return m ? m.points(days) || [] : []; } };
const chlorinatorLog = { read: (days: number, now: number, id: number, firstId?: number): ChlorinatorOutputHour[] => { const c = chlorinatorSource(); return c ? c.outputHours(days, now, id, firstId) || [] : []; } };
const chlorinatorPowerLog = { read: (days: number, now: number, id: number) => { const c = chlorinatorSource(); return c ? c.powerEvents(days, now, id) || [] : []; } };
const firstChlorinatorId = () => { const c = chlorinatorSource(); return c ? c.firstId() : undefined; };
const mergeSwgEntries = (own: SwgEntry[], others: SwgEntry[]) => host().shared.mergeSwgEntries(own, others);
const pctAtFromHours = (hours: ChlorinatorOutputHour[]) => host().shared.pctAtFromHours(hours);
const saltHistory = { daily: (days: number) => { const s = saltSource(); return s ? s.daily(days) || [] : []; } };
const waterEvents = () => { const w = waterLogSource(); return w ? w.list() || [] : []; };
// njsPC's level sensor: its daily levels (one a local day) as far back as the long rows can reach; none when there is no sensor or it fails.
const sensorDailyLevels = (now: number) => { const l = levelSource(); if (!l) return []; try { return l.daily(now - 2 * LONG_DAYS_MS, now) || []; } catch (err) { return []; } };
const forecastAt = (t: number) => { const f = forecastSource(); return f ? f.at(t) : undefined; };

const KEEP_MS = 548 * DAY_MS;          // 18 months
const SCORE_DAYS = 60;                 // how far back onReadings looks for tests not scored yet
const LONG_DAYS = 400;                 // the CYA path starts at the oldest CYA test this far back (see longRows)
const LONG_DAYS_MS = LONG_DAYS * DAY_MS;

// ---------------------------------------------------------------- input sources

export type BenchWeatherSource = (from: number, to: number) => BenchWeatherHour[];
export type BenchWaterTempSource = (from: number, to: number) => BenchTempHour[];
export type BenchPumpSource = (from: number, to: number) => BenchPumpHour[];
// the three hourly sources njsPC registers (source.weather.hours, source.waterTemp.hours, source.pump.hours); undefined while not available
const hoursFn = <T>(s: HoursSource<T> | undefined): ((a: number, b: number) => T[]) | undefined => s ? (a: number, b: number) => s.hours(a, b) : undefined;
const weatherSource = (): BenchWeatherSource | undefined => hoursFn(weatherHoursSource());
const waterTempSource = (): BenchWaterTempSource | undefined => hoursFn(waterTempHoursSource());
const pumpSource = (): BenchPumpSource | undefined => hoursFn(pumpHoursSource());
function fromSource<T>(name: string, fn: ((a: number, b: number) => T[]) | undefined, from: number, to: number): T[] {
    if (!fn) return [];
    try { return fn(from, to) || []; }
    catch (err) { logger.warn(`SWG Assist bench: the ${name} source failed: ${err && err.message}`); return []; }
}

// ---------------------------------------------------------------- settings and files

export interface BenchSettings { enabled: boolean; geometry: BenchGeometry; variants: BenchVariant[]; cya: CyaSettings; scoring: ScoringSettings; chem: ChemSettings; water: WaterSettings; }
export interface BenchFitRow { t: number; id: string; v: number; fit?: Fit; cya?: number; clearness?: number; replay?: boolean; }
export type BenchMode = 'nowcast' | 'forecast' | 'live';
// sunShare: the share of the projected loss that is the sun term (models). revised*: the revised hindcast after a later CYA test (see the top).
// gen: the chlorine credited over the gap; cov: its input coverage; flags: as judged when the row was written (the scoreboard judges again with the
// settings of the day, see scoreFlags).
export interface BenchScoreRow {
    t: number; id: string; v: number; horizon: 'next' | 'skip'; mode: BenchMode;
    t1: number; f1: number; test: number; proj: number; miss: number; days: number; fitAt?: number; replay?: boolean;
    sunShare?: number; revisedProj?: number; revisedMiss?: number; revisedAt?: number;
    gen?: number; cov?: number; flags?: ScoreFlag[];
    fallback?: boolean;   // a model scored on its 14-day plain fallback (too few intervals to fit), flagged 'fallback'
    liveWas?: number;   // a live row: the projection it was first scored with, when SWG Assist's projection at that test was worked out again since
    adj?: number;       // a live row of a variant with dilution: what the water balance adds to SWG Assist's projection (kept when the point is worked out again)
    wx?: 'saved';       // a forecast row that used the weather forecast saved at the check (AutoSwgBenchForecast.ts); without it it knew only the clearness
}

export interface BenchCyaTestRow {
    t: number; kind: 'test'; ppm: number; projected?: number; status?: string; reason?: string; rainKBefore?: number; rainKAfter?: number;
    adviceRule?: number; baseline?: boolean; revised?: number;
}
export interface BenchDriftRow extends DriftCheck { kind: 'drift'; id: string; v: number; }
// The variant the CYA advice and the drift check use: sun-cya-30, or the first model variant on the CYA path.
const MAIN_VARIANT = 'sun-cya-30';
// What every model is compared against on the scoreboard: model a, SWG Assist's own calculation run by the bench. It is the same calculation whatever
// model is active, and it is replayed too, so the live and the replay tables have the same baseline.
const BASELINE_VARIANT = 'live';
const BASELINE_DAYS = 120;

const SETTINGS_FILE = 'autoSwgBench.json', FITS_FILE = 'autoSwgBenchFits.jsonl', SCORES_FILE = 'autoSwgBenchScores.jsonl', CYA_FILE = 'autoSwgBenchCya.jsonl';
// the water balance (AutoSwgBenchChem.ts): the pH fits and scores, and each run's projection (pH, CSI, TA and CYA ahead, and the acid advice) for the
// History panel (AutoSwgBenchHistorySource.ts on the wiring branch)
const CHEM_SCORES_FILE = 'autoSwgBenchChemScores.jsonl', CHEM_RUNS_FILE = 'autoSwgBenchChem.jsonl';
const CHEM_AHEAD_DAYS = 7, CHEM_STEP_MS = 6 * HOUR_MS;
// Each check's FC projection by every variant that uses the weather (the models, and any with the water balance), for the History panel: from the
// last FC reading to the check on the weather that happened, then FC_AHEAD_DAYS ahead on the saved forecast. Kept FC_KEEP_DAYS days.
// The FC of a logged run's points at t, straight between the points; undefined outside them.
export function fcAtPoints(pts: [number, number][], t: number): number | undefined {
    if (!pts.length || t < pts[0][0] || t > pts[pts.length - 1][0]) return undefined;
    for (let k = 1; k < pts.length; k++) {
        if (pts[k][0] >= t) { const [ta, fa] = pts[k - 1], [tb, fb] = pts[k]; return tb === ta ? fb : Math.round((fa + (fb - fa) * (t - ta) / (tb - ta)) * 100) / 100; }
    }
    return pts[pts.length - 1][1];
}
const FC_RUNS_FILE = 'autoSwgBenchFc.jsonl', FC_AHEAD_DAYS = 3, FC_KEEP_DAYS = 180, FC_MAX_READING_AGE_DAYS = 10;
// The periods the scoreboard's live figures and the comparisons are worked out for (a review every month or two looks at the last few months).
const BOARD_PERIODS: [string, number | undefined][] = [['d30', 30], ['d60', 60], ['d90', 90], ['d180', 180], ['all', undefined]];
// An automatic check right after SWG Assist's active model ran one (estimateAt) is that check, not a second one.
const ESTIMATE_COVERS_MS = 10 * 60000;

function sameDefinition(a: BenchVariant, b: BenchVariant): boolean {
    // both read the same way and their keys in one order, so a default (written in its own order) and its edited copy compare alike
    const strip = (v: BenchVariant) => {
        const n: any = Object.assign({}, normalizeVariant(v) || v, { version: 0, label: undefined, short: undefined, tag: undefined, retired: undefined });
        return JSON.stringify(Object.keys(n).sort().reduce((o: any, k) => { o[k] = n[k]; return o; }, {}));
    };
    return strip(a) === strip(b);
}

export function normalizeVariant(raw: any): BenchVariant | undefined {
    if (!raw || typeof raw.id !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(raw.id)) return undefined;
    const kind = raw.kind === 'live' || raw.kind === 'copy' || raw.kind === 'plain' || raw.kind === 'model' ? raw.kind : undefined;
    if (!kind) return undefined;
    const v: BenchVariant = { id: raw.id, version: Number(raw.version) > 0 ? Math.floor(Number(raw.version)) : 1, kind: kind };
    if (typeof raw.label === 'string') v.label = raw.label.slice(0, 80);
    if (typeof raw.short === 'string' && raw.short.trim()) v.short = raw.short.trim().slice(0, 24);
    if (typeof raw.tag === 'string' && raw.tag.length === 1 && VARIANT_TAGS.indexOf(raw.tag) >= 0) v.tag = raw.tag;
    if (raw.retired === true) v.retired = true;
    const num = (k: string, lo: number, hi: number) => { const x = Number(raw[k]); if (raw[k] !== undefined && raw[k] !== null && isFinite(x)) (v as any)[k] = Math.max(lo, Math.min(hi, x)); };
    if (kind === 'plain') { num('windowDays', 1, 60); if (!v.windowDays) v.windowDays = 14; }
    if (kind === 'model') {
        num('fitDays', 7, 120); num('ridge', 0, 100); num('minIntervals', 2, 50); num('minGapDays', 0, 3);
        v.sun = ['none', 'station', 'pool', 'poolHourHigh', 'clearPool', 'solarTemp'].indexOf(raw.sun) >= 0 ? raw.sun : 'pool';
        v.fcTerm = raw.fcTerm === 'fc' || raw.fcTerm === 'none' ? raw.fcTerm : 'fcCya';
        v.fcPath = raw.fcPath === 'held' ? 'held' : 'model';
        // not set: CYA held at the last test (how version 1 of the models ran); the switches are only stored when on
        if (raw.cya === 'path' || raw.cya === 'held') v.cya = raw.cya;
        if (raw.temp === true) v.temp = true;
        if (raw.rainWash === true) v.rainWash = true;
        if (raw.ph === true) v.ph = true;
    }
    if (raw.dilution === true) v.dilution = true;
    if ((kind === 'plain' || kind === 'model' || kind === 'copy') && raw.steadyFc === true) v.steadyFc = true;
    return v;
}

// PoolMath's water temperatures in F (units 1 is C).
function poolMathWaterTemps(): WaterTemp[] {
    const out: WaterTemp[] = [];
    try {
        for (const e of readPoolMathArchive().entries) {
            if (e.type !== 'testlog' || typeof e.waterTemp !== 'number') continue;
            const t = new Date(e.ts).getTime();
            const f = e.waterTempUnits === 1 ? e.waterTemp * 9 / 5 + 32 : e.waterTemp;
            if (isFinite(t) && isFinite(f) && f > 32 && f < 110) out.push({ t: t, f: f });
        }
    }
    catch (err) { logger.warn(`SWG Assist bench: could not read PoolMath's water temperatures: ${err && err.message}`); }
    return out.sort((a, b) => a.t - b.t);
}

// A short local date for the acid advice ('Nov 20').
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function shortDate(t: number): string { const d = new Date(t); return `${MONTHS[d.getMonth()]} ${d.getDate()}`; }

// A local date for the advice text (YYYY-MM-DD).
function localDate(t: number): string {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const round = (x: number, d: number = 2) => { const m = Math.pow(10, d); return Math.round(x * m) / m; };

// What gatherInputs gives the models (see there).
export interface BenchInputs {
    rows: BenchHour[]; readings: FcReading[]; cya: CyaTest[]; intervals: Interval[]; sources: BenchSources; gallons: number;
    cyaAdds: CyaAddition[]; saltAdds: CyaAddition[]; cyaSrc: CyaSource; cyaPathAt: (asOf: number) => CyaPath;
    starts: InputStarts; skipFit: (iv: Interval) => boolean;
    // the same for the model fits, which keep a trip-length gap (a long interval, see fitVariant) and leave out only longer gaps and thin inputs
    skipFitTrips: (iv: Interval) => boolean;
}

class AutoSwgBench {
    private settings: BenchSettings | undefined;
    private busy = false;
    private lastCheck: number | undefined;
    private lastScored: number | undefined;
    private lastError: string | undefined;
    private replayState: { running: boolean; since?: number; done?: number; total?: number; finishedAt?: number; error?: string } = { running: false };
    private simState: { running: boolean; request?: any; done?: number; total?: number; startedAt?: number; finishedAt?: number; error?: string; results?: any } = { running: false };

    // ------------------------------------------------------------ the job queue (design section 6)
    //
    // The checks, the scoring of new readings, replays, simulations and the scoreboard run one at a time in the order asked. A job asked for while
    // the same kind is waiting joins it (two scoring requests become one); nothing is skipped because something else is running.
    private jobs: { kind: string; run: () => Promise<void>; waiters: (() => void)[] }[] = [];
    private draining = false;
    private runningJob: string | undefined;
    private enqueue(kind: string, run: () => Promise<void>): Promise<void> {
        const same = this.jobs.find(j => j.kind === kind);
        if (same) return new Promise<void>(resolve => same.waiters.push(resolve));
        const job = { kind: kind, run: run, waiters: [] as (() => void)[] };
        this.jobs.push(job);
        const p = new Promise<void>(resolve => job.waiters.push(resolve));
        void this.drain();
        return p;
    }
    private async drain() {
        if (this.draining) return;
        this.draining = true;
        try {
            while (this.jobs.length) {
                const job = this.jobs.shift();
                if (isAborting()) { job.waiters.forEach(w => w()); continue; }
                this.runningJob = job.kind;
                this.busy = true;
                markYield();
                try { await job.run(); }
                catch (err) { logger.warn(`SWG Assist bench: ${job.kind} failed: ${err && err.message}`); }
                finally { this.busy = false; this.runningJob = undefined; job.waiters.forEach(w => w()); }
            }
        }
        finally { this.draining = false; }
    }
    public queueStatus(): { running?: string; waiting: string[] } { return { running: this.runningJob, waiting: this.jobs.map(j => j.kind) }; }

    public getSettings(): BenchSettings {
        if (this.settings) return this.settings;
        let raw: any;
        try { raw = JSON.parse(fs.readFileSync(dataFile(SETTINGS_FILE), 'utf8')); }
        catch (err) { if (err && err.code !== 'ENOENT') logger.warn(`SWG Assist bench: could not read ${SETTINGS_FILE}: ${err.message}`); }
        const variants: BenchVariant[] = raw && Array.isArray(raw.variants) ? raw.variants.map(normalizeVariant).filter((v: any) => !!v) : DEFAULT_VARIANTS.map(v => Object.assign({}, v));
        // model a was SWG Assist's own projection until version 2 (see migrateLiveVariant): it becomes the copy and its scores move to the exact model
        const oldLive = variants.find(v => v.id === 'live' && v.kind === 'live');
        const migrated = migrateLiveVariant(variants);
        // a default variant added in a later release joins a stored list (the stored ones are kept as they are)
        for (const d of DEFAULT_VARIANTS) if (!variants.some(v => v.id === d.id)) variants.push(Object.assign({}, d));
        // each model's one-character tag; given once and saved, so it never changes (with no saved list the defaults get theirs in their order,
        // the same each time, and the first save keeps them)
        const tagged = assignTags(variants);
        this.settings = { enabled: !raw || raw.enabled !== false, geometry: normalizeGeometry(raw && raw.geometry), variants: variants, cya: normalizeCyaSettings(raw && raw.cya), scoring: normalizeScoring(raw && raw.scoring), chem: normalizeChemSettings(raw && raw.chem), water: normalizeWaterSettings(raw && raw.water) };
        if ((tagged || migrated) && raw && Array.isArray(raw.variants)) {
            try { this.writeSettings(this.settings); }
            catch (err) { logger.warn(`SWG Assist bench: could not save the model tags: ${err && err.message}`); }
        }
        if (migrated && oldLive) {
            try {
                const rows = this.readRows<BenchScoreRow>(SCORES_FILE);
                const n = moveLiveScores(rows, oldLive.version + 1);
                if (n) this.writeAllRows(SCORES_FILE, rows);
                logger.info(`SWG Assist bench: model a is now the bench's copy of SWG Assist's calculation; its ${n} live score${n === 1 ? '' : 's'} moved to ${EXACT_VARIANT}, SWG Assist's own projection.`);
            }
            catch (err) { logger.warn(`SWG Assist bench: could not move model a's scores: ${err && err.message}`); }
        }
        return this.settings;
    }
    private writeSettings(s: BenchSettings) {
        const file = dataFile(SETTINGS_FILE);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2), 'utf8');
        fs.renameSync(`${file}.tmp`, file);
        this.settings = s;
    }
    // Changes the settings. A variant whose definition changed gets the next version (its old version's rows stay, scored apart); one that is not
    // in the list is kept; `retired` hides it from the checks.
    public putSettings(body: any): BenchSettings {
        const cur = this.getSettings();
        const next: BenchSettings = { enabled: cur.enabled, geometry: cur.geometry, variants: cur.variants.map(v => Object.assign({}, v)), cya: cur.cya, scoring: cur.scoring, chem: cur.chem, water: cur.water };
        if (body && typeof body.enabled === 'boolean') next.enabled = body.enabled;
        // the scoring settings, as { scoring: {...} } or as maxGapDays, minCoverage, minGapN, tripGapDays at the top
        if (body && typeof body === 'object') {
            const sc = Object.assign({}, body.scoring && typeof body.scoring === 'object' ? body.scoring : {});
            for (const k of ['maxGapDays', 'minCoverage', 'minGapN', 'tripGapDays']) if (body[k] !== undefined) sc[k] = body[k];
            if (Object.keys(sc).length) next.scoring = normalizeScoring(Object.assign({}, cur.scoring, sc));
        }
        if (body && body.cya && typeof body.cya === 'object') next.cya = normalizeCyaSettings(Object.assign({}, cur.cya, body.cya));
        if (body && body.chem && typeof body.chem === 'object') next.chem = normalizeChemSettings(Object.assign({}, cur.chem, body.chem));
        if (body && body.water && typeof body.water === 'object') next.water = normalizeWaterSettings(Object.assign({}, cur.water, body.water));
        if (body && body.geometry) next.geometry = normalizeGeometry(Object.assign({}, cur.geometry, body.geometry));
        if (body && Array.isArray(body.variants)) {
            for (const raw of body.variants) {
                const v = normalizeVariant(Object.assign({ version: 1 }, raw));
                if (!v) continue;
                const k = next.variants.findIndex(x => x.id === v.id);
                // the tag is the bench's to give: a new model gets the next free one, an edited one keeps its own
                delete v.tag;
                if (k < 0) { v.version = 1; next.variants.push(v); continue; }
                const old = next.variants[k];
                v.version = sameDefinition(old, v) ? old.version : old.version + 1;
                if (old.tag) v.tag = old.tag;
                next.variants[k] = v;
            }
            assignTags(next.variants);
        }
        this.writeSettings(next);
        this.waterVersion++;
        if (this.board) this.boardStale();
        return next;
    }

    // The bench's row files are read once and kept in memory (design F1): only the bench writes them, and every write here updates the copy. A
    // caller gets copies of the rows, so changing one changes nothing until it is written.
    private rowCache = new Map<string, any[]>();
    private readRows<T>(name: string): T[] {
        let rows = this.rowCache.get(name);
        if (!rows) {
            rows = [];
            try {
                for (const line of fs.readFileSync(dataFile(name), 'utf8').split('\n')) {
                    if (!line.trim()) continue;
                    try { rows.push(JSON.parse(line)); } catch (err) { /* a line cut short by a power loss */ }
                }
            }
            catch (err) { if (err && err.code !== 'ENOENT') logger.warn(`SWG Assist bench: could not read ${name}: ${err.message}`); }
            this.rowCache.set(name, rows);
        }
        return rows.map(r => r && typeof r === 'object' ? Object.assign({}, r) : r) as T[];
    }
    // At start: the row files read into memory by the queue, a slice of lines at a time with the event loop given back between slices, so the first
    // request that needs one (the History panel's model lines, the scoreboard) finds it already read. Before, that request read and parsed the file in one
    // go: on the Pi the 4.6 MB projection runs file held njsPC 0.8 to 0.9 s on the first History load after each start (2026-12-06). A file read
    // meanwhile by a request is left as that read it; writes come from queued jobs, which wait for this one.
    public warmRows(): Promise<void> {
        return this.enqueue('warm', async () => {
            for (const name of [FC_RUNS_FILE, SCORES_FILE, FITS_FILE, CHEM_SCORES_FILE, CHEM_RUNS_FILE, CYA_FILE]) {
                if (this.rowCache.has(name)) continue;
                let text = '';
                try { text = await fs.promises.readFile(dataFile(name), 'utf8'); }
                catch (err) { if (err && err.code !== 'ENOENT') logger.warn(`SWG Assist bench: could not read ${name}: ${err.message}`); }
                await yieldIfDue();
                const rows: any[] = [];
                let at = 0, n = 0;
                while (at < text.length) {
                    let end = text.indexOf(String.fromCharCode(10), at);
                    if (end < 0) end = text.length;
                    const line = text.slice(at, end);
                    at = end + 1;
                    if (line.trim()) { try { rows.push(JSON.parse(line)); } catch (err) { /* a line cut short by a power loss */ } }
                    if ((++n & 63) === 0) await yieldIfDue();
                }
                if (!this.rowCache.has(name)) this.rowCache.set(name, rows);
                await yieldIfDue();
            }
            // and the year of hourly rows the CYA path and the water report are built on
            try { await this.longRowsAsync(); } catch (err) { logger.warn(`SWG Assist bench: could not build the hourly rows: ${err && err.message}`); }
        });
    }
    public rowsCached(name: string): boolean { return this.rowCache.has(name); }
    private appendRows(name: string, rows: any[]) {
        if (!rows.length) return;
        const file = dataFile(name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
        const c = this.rowCache.get(name);
        if (c) for (const r of rows) c.push(r && typeof r === 'object' ? Object.assign({}, r) : r);
    }
    // Rewrites a file keeping the rows `keep` accepts and those not older than 18 months.
    private rewriteRows(name: string, keep: (r: any) => boolean) {
        const cut = Date.now() - KEEP_MS;
        this.writeAllRows(name, this.readRows<any>(name).filter(r => r && r.t >= cut && keep(r)));
    }
    // The same, from a queued job: the rows written a slice at a time with the event loop given back between slices, and the file written
    // without holding it. 2026-12-07: the weekly trim of the 4.7 MB projection runs file, first due at the first check after a start, held njsPC
    // about 1.7 s on the Pi in one go.
    private async rewriteRowsAsync(name: string, keep: (r: any) => boolean) {
        const cut = Date.now() - KEEP_MS;
        const rows = this.readRows<any>(name).filter(r => r && r.t >= cut && keep(r));
        await yieldIfDue();
        const parts: string[] = [];
        for (let i = 0; i < rows.length; i++) { parts.push(JSON.stringify(rows[i])); if ((i & 63) === 63) await yieldIfDue(); }
        const file = dataFile(name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const nl = String.fromCharCode(10);
        await fs.promises.writeFile(`${file}.tmp`, parts.join(nl) + (rows.length ? nl : ''), 'utf8');
        await yieldIfDue();
        fs.renameSync(`${file}.tmp`, file);
        this.rowCache.set(name, rows);
    }
    private writeAllRows(name: string, rows: any[]) {
        const file = dataFile(name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
        fs.renameSync(`${file}.tmp`, file);
        this.rowCache.set(name, rows.map(r => r && typeof r === 'object' ? Object.assign({}, r) : r));
    }
    // The sun of every hour a job will read, worked out in slices before it builds its rows (see warmSun).
    private async warmFor(from: number, to: number) {
        const loc: any = host().config.location();
        await warmSun(from, to, loc && loc.latitude, loc && loc.longitude, this.getSettings().geometry, () => pause(0));
    }

    // ------------------------------------------------------------ inputs

    // Everything the models read for [from, to]: the hourly rows, the FC readings, the CYA tests, and the intervals between readings.
    // CYA: the tests, the stabilizer and salt additions, and the path as known at any moment (cyaPathAt, kept for the life of these inputs).
    // The work is in stages (gatherSteps): gatherInputs runs them in one go, gatherInputsAsync gives the event loop back between them.
    public gatherInputs(from: number, to: number): BenchInputs {
        const g = this.gatherSteps(from, to);
        let r = g.next();
        while (!r.done) r = g.next();
        return r.value;
    }
    public async gatherInputsAsync(from: number, to: number): Promise<BenchInputs> {
        await this.longRowsAsync();
        const g = this.gatherSteps(from, to);
        let r = g.next();
        while (!r.done) { await yieldIfDue(); r = g.next(); }
        return r.value;
    }
    private *gatherSteps(from: number, to: number): Generator<void, BenchInputs, void> {
        const cfg: any = host().config.autoSwg();
        const gallons = cfg.gallons > 0 ? cfg.gallons : 0;
        const sources = yield* this.sourcesSteps(from, to, true);
        yield;
        const rows = yield* buildHourlyInputsSteps(sources, from, to, this.getSettings().geometry);
        yield;
        const readings = archivedFcReadings().map(r => ({ t: r.ts.getTime(), fc: r.value })).filter(r => r.t >= from && r.t <= to);
        const c = this.cyaInputs(gallons);
        yield;
        const cya = c.cya, cyaAdds = c.cyaAdds, saltAdds = c.saltAdds, cyaPathAt = c.pathAt;
        const settings = this.getSettings();
        // each hour's concentration factor from the water balance as known now (rain, evaporation, the water log), for the variants with dilution
        const bal = cyaPathAt(Math.min(to, Date.now())).water;
        yield;
        if (bal) for (let i = 0; i < rows.length; i++) { rows[i].dil = balanceFactor(bal, rows[i].t - HOUR_MS, rows[i].t); if (i % 500 === 499) yield; }
        yield;
        // the intervals the model fits leave out: a long gap or thin inputs (see scoreFlags)
        const starts = inputStarts(rows), sc = settings.scoring;
        const skipFit = (iv: Interval) => gapDays(iv) > sc.maxGapDays || spanCoverage(rows, iv.t1, iv.t2, starts) < sc.minCoverage;
        const skipFitTrips = (iv: Interval) => (gapDays(iv) > sc.maxGapDays && !isTripGap(gapDays(iv), sc)) || spanCoverage(rows, iv.t1, iv.t2, starts) < sc.minCoverage;
        return {
            rows: rows, readings: readings, cya: cya, intervals: intervalsFrom(readings, rows), sources: sources, gallons: gallons,
            cyaAdds: cyaAdds, saltAdds: saltAdds, cyaSrc: { tests: cya, path: (asOf: number) => cyaPathAt(asOf).at }, cyaPathAt: cyaPathAt,
            starts: starts, skipFit: skipFit, skipFitTrips: skipFitTrips
        };
    }
    // What buildHourlyInputs reads for [from, to]. `withPlace` false leaves out the place, so no sun geometry is worked out (the long rows).
    private sourcesFor(from: number, to: number, withPlace: boolean): BenchSources {
        const g = this.sourcesSteps(from, to, withPlace);
        let r = g.next();
        while (!r.done) r = g.next();
        return r.value;
    }
    // The same in steps, yielding between the reads, so a queued job can give the event loop back between them (see longRowsAsync).
    private *sourcesSteps(from: number, to: number, withPlace: boolean): Generator<void, BenchSources, void> {
        const cfg: any = host().config.autoSwg();
        const gallons = cfg.gallons > 0 ? cfg.gallons : 0;
        const id = typeof cfg.chlorinatorId === 'number' ? cfg.chlorinatorId : firstChlorinatorId();
        const chlor: any = typeof id === 'number' ? host().config.chlorinator(id) : undefined;
        const days = Math.ceil((Date.now() - from) / DAY_MS) + 2;
        const outputHours = typeof id === 'number' ? chlorinatorLog.read(days, Date.now(), id, firstChlorinatorId()) : [];
        yield;
        let cycle: CycleContext | undefined;
        if (chlor && chlor.cycleHours > 0) {
            const events = chlorinatorPowerLog.read(days + 1, Date.now(), id).map(e => ({ t: new Date(e.t).getTime(), on: e.on }));
            if (events.length) cycle = { cycle: { cycleHours: chlor.cycleHours, restartsOnPower: chlor.cycleRestartsOnPower, burstFirst: chlor.burstFirst }, events: events, since: events[0].t, pctAt: pctAtFromHours(outputHours) };
        }
        yield;
        const own: SwgEntry[] = toLocalSwgEntries(readAutoSwgHistory()).map(e => ({ ts: new Date(e.ts).getTime(), ppmPerDay: e.ppmPerDay, hrs: e.hrs, pct: e.pct }));
        yield;
        const pm: SwgEntry[] = archivedSwgEvents().map(e => ({ ts: e.ts.getTime(), ppmPerDay: e.ppmPerDay, hrs: e.hrs, pct: e.pct }));
        const swgEntries = mergeSwgEntries(own, pm).filter((e: any) => !(e.ts > to));
        const chlorine = cfg.creditChlorineAdditions === false ? [] : archivedChlorineAdditions().filter(a => a.ts.getTime() <= to).map(a => ({ ts: a.ts.getTime(), ppm: chlorinePpm(a.percent, a.ml, gallons) }));
        yield;
        const weather = fromSource('weather', weatherSource(), from - DAY_MS, to);
        yield;
        const waterTemp = fromSource('water temperature', waterTempSource(), from, to);
        yield;
        const pump = fromSource('pump', pumpSource(), from, to);
        yield;
        // each day's median at the middle of its 24 hours (daily() dates are the ISO end of each block)
        const salt = saltHistory.daily(days).map(d => ({ t: new Date(d.date).getTime() - DAY_MS / 2, ppm: d.median })).filter(d => isFinite(d.t));
        yield;
        const ph = chemFromEntries(readPoolMathArchive().entries).ph.map(p => ({ t: p.t, v: p.v }));
        const solarTemp = fromSource('solar sensor', hoursFn<any>(solarTempSource()), from - HOUR_MS, to);
        yield;
        const loc: any = host().config.location();
        return {
            lat: withPlace && loc && typeof loc.latitude === 'number' ? loc.latitude : undefined, lon: withPlace && loc && typeof loc.longitude === 'number' ? loc.longitude : undefined,
            gallons: gallons, cellLbsPerDay: chlor ? chlor.cellLbsPerDay : (cfg.swgLbsPerDay || 0),
            // what was logged by `to` only: a check works from what was known when it was triggered, not from a % or an addition logged during it
            outputHours: outputHours, cycle: cycle, swgEntries: swgEntries, chlorine: chlorine, weather: weather, waterTemp: waterTemp, pump: pump, salt: salt, ph: ph, solarTemp: solarTemp
        };
    }

    // The long hourly rows the CYA path and the chemistry paths are built on: from the oldest CYA test of the last LONG_DAYS days (at least 60 days back)
    // to now, whatever window a caller works on, so the check, the summary, the route and a replay all see the same path. Kept for the hour. No sun
    // geometry is worked out for them: only the rain, salt, water temperature, pump time and cell output are read.
    private longCache: { hour: number; from: number; rows: BenchHour[] } | undefined;
    private longKey(now: number): { hour: number; from: number } {
        const hour = Math.floor(now / HOUR_MS);
        const cut = now - LONG_DAYS * DAY_MS;
        const oldest = archivedCyaReadings().map(r => r.ts.getTime()).filter(t => t >= cut).reduce((m, t) => Math.min(m, t), now - 60 * DAY_MS);
        return { hour: hour, from: Math.floor((oldest - DAY_MS) / HOUR_MS) * HOUR_MS };
    }
    public longRows(now: number = Date.now()): { from: number; rows: BenchHour[] } {
        const k = this.longKey(now);
        if (this.longCache && this.longCache.hour === k.hour && this.longCache.from === k.from) return this.longCache;
        const to = k.hour * HOUR_MS;
        const rows = buildHourlyInputs(this.sourcesFor(k.from, to, false), k.from, to, this.getSettings().geometry);
        this.longCache = { hour: k.hour, from: k.from, rows: rows };
        return this.longCache;
    }
    // The same, built by a queued job a step at a time with the event loop given back between steps, and kept for the hour as longRows keeps it, so the
    // request or check that needs it next finds it built (2026-12-07: built in one go on the first water report after a start, it held njsPC 1.4 s on the Pi).
    public async longRowsAsync(now: number = Date.now()): Promise<{ from: number; rows: BenchHour[] }> {
        const k = this.longKey(now);
        if (this.longCache && this.longCache.hour === k.hour && this.longCache.from === k.from) return this.longCache;
        const to = k.hour * HOUR_MS;
        const gs = this.sourcesSteps(k.from, to, false);
        let s = gs.next();
        while (!s.done) { await yieldIfDue(); s = gs.next(); }
        const gr = buildHourlyInputsSteps(s.value, k.from, to, this.getSettings().geometry);
        let r = gr.next();
        while (!r.done) { await yieldIfDue(); r = gr.next(); }
        this.longCache = { hour: k.hour, from: k.from, rows: r.value };
        return this.longCache;
    }

    // The CYA tests, the stabilizer and salt additions, PoolMath's water temperatures, and the path as known at any moment, on the long rows (one path
    // builder for every caller). The path at a moment is kept for the life of these inputs.
    public cyaInputs(gallons: number, now: number = Date.now()): { cya: CyaTest[]; cyaAdds: CyaAddition[]; saltAdds: CyaAddition[]; waterTemps: WaterTemp[]; pathAt: (asOf: number) => CyaPath; rows: BenchHour[]; water?: any } {
        const long = this.longRows(now);
        const cya = archivedCyaReadings().map(r => ({ t: r.ts.getTime(), ppm: r.value })).filter(c => c.t >= long.from);
        const cyaAdds: CyaAddition[] = archivedStabilizerAdditions(gallons || undefined).map(a => ({ t: a.ts.getTime(), ppm: a.ppm })).filter(a => a.ppm > 0);
        const saltAdds: CyaAddition[] = archivedSaltAdditions().map(a => ({ t: a.ts.getTime(), ppm: saltAdditionPpm(a.pounds, gallons) })).filter(a => a.ppm > 0);
        const waterTemps = poolMathWaterTemps();
        const settings = this.getSettings();
        const defaultK = defaultRainK(polygonArea(settings.geometry.outline), gallons);
        const water: any = this.waterOptions(gallons);
        // the rain and formula evaporation of the long rows, once, for fitting evaporation and rain from the level readings (see AutoSwgBenchWater.ts)
        if (water) {
            let cal: WaterCalibration | undefined;
            const temps = waterTemps.filter(x => isFinite(x.f)).sort((a, b) => a.t - b.t);
            water.calibration = () => cal || (cal = waterCalibration(long.rows, water.depth, waterTempLookup(temps)));
            // the level sensor's daily levels: one dropped when it is far from the level the balance had reached (see gateSensorLevels)
            if (water.sensorEvents.length) {
                const g = gateSensorLevels(long.rows, water.depth, water.settings, water.events, { waterTempAt: waterTempLookup(temps), spillInches: water.spillInches });
                water.events = g.events; water.sensorDropped = g.dropped;
            }
        }
        const memo = new Map<number, CyaPath>();
        const pathAt = (asOf: number): CyaPath => {
            let p = memo.get(asOf);
            if (!p) { p = cyaPath(cya, cyaAdds, long.rows, settings.cya, asOf, { saltAdds: saltAdds, defaultK: defaultK, waterTemps: waterTemps, water: water }); memo.set(asOf, p); }
            return p;
        };
        return { cya: cya, cyaAdds: cyaAdds, saltAdds: saltAdds, waterTemps: waterTemps, pathAt: pathAt, rows: long.rows, water: water };
    }
    // The water balance's inputs: the pool's mean depth (gallons over the outline's area), the settings, the local water log, the deck as the spill level.
    private waterOptions(gallons: number) {
        const s = this.getSettings();
        const depth = meanDepthInches(gallons, polygonArea(s.geometry.outline));
        if (!(depth > 0)) return undefined;
        // your water log, with the level sensor's daily levels beside it (never written to the log; your own level reading wins on its day)
        const own: WaterEvent[] = waterEvents(), now = Date.now();
        const sensorEvents = sensorLevelEvents(sensorDailyLevels(now), own, s.water, now, localDate);
        return { depth: depth, settings: s.water, events: sensorEvents.length ? own.concat(sensorEvents).sort((a, b) => a.t - b.t) : own, sensorEvents: sensorEvents, sensorDropped: [] as { t: number; level: number; predicted: number }[], spillInches: s.geometry.deckToWaterIn };
    }
    private maxFitDays(): number { return Math.max(30, ...this.getSettings().variants.map(v => Math.max(v.fitDays || 0, v.windowDays || 0) + 2)); }

    // ------------------------------------------------------------ fit and score

    // What a variant freezes at a check: its fit (models), its rate (plain), and for the forecast the CYA and the recent clearness.
    private async fitAt(v: BenchVariant, inp: ReturnType<AutoSwgBench['gatherInputs']>, t: number, replay: boolean): Promise<BenchFitRow | undefined> {
        if (v.kind === 'live') return undefined;
        const row: BenchFitRow = { t: t, id: v.id, v: v.version };
        if (replay) row.replay = true;
        if (v.kind === 'plain') {
            const r = plainRate(inp.intervals, t, v.windowDays || 14, v.dilution ? (iv => intervalDilution(iv, inp.rows)) : undefined, v.steadyFc);
            if (typeof r !== 'number') return undefined;
            row.fit = { a: 0, b: r, n: 0, plainRate: r };
            return row;
        }
        if (v.kind === 'copy') {
            // SWG Assist's own calculation as of the check, with every setting and input it uses (its burn, its weight as it stands then, its FC now)
            const proj = this.projectorFor(inp);
            const r = proj ? await proj(t) : undefined;
            if (!r) return undefined;
            row.fit = { a: 0, b: round(r.burn, 3), n: 0, w: r.weight, avgDil: round(this.avgDilution(inp, t), 3), fcNow: r.fc, from: r.reading.t };
            if (v.steadyFc) {
                // the per-FC copy: the same calculation, its FC now moved by what the burn per ppm of FC changes since the test
                const ref = this.copyFcRef(inp, r.reading.t);
                if (typeof ref !== 'number') return undefined;
                row.fit.fcRef = round(ref, 3);
                const d = this.copyFcDelta(inp, r.burn, r.weight, ref, r.reading.t, r.reading.fc, t);
                if (typeof d !== 'number') return undefined;
                row.fit.fcNow = round(Math.max(0, r.fc + d), 3);
            }
            return row;
        }
        const fit = fitVariant(v, inp.intervals, inp.rows, inp.cyaSrc, t, inp.skipFitTrips, this.getSettings().scoring.maxGapDays);
        if (!fit) return undefined;
        row.fit = fit;
        const c = recentClearness(inp.rows, t);
        if (typeof c === 'number') row.clearness = Math.round(c * 1000) / 1000;
        row.cya = round(cyaFor(v, inp.cyaSrc, t)(t), 1);
        return row;
    }

    // The scores of one test for one variant from its frozen fit: both horizons, nowcast and (for models) forecast.
    private async scoreTest(v: BenchVariant, inp: ReturnType<AutoSwgBench['gatherInputs']>, k: number, fit: BenchFitRow, replay: boolean): Promise<BenchScoreRow[]> {
        const out: BenchScoreRow[] = [];
        const test = inp.readings[k];
        for (const [horizon, back] of [['next', 1], ['skip', 2]] as ['next' | 'skip', number][]) {
            const start = inp.readings[k - back];
            if (!start || !(test.t - start.t > 0.3 * DAY_MS)) continue;
            const gen = generationBetween(inp.rows, start.t, test.t);
            const modes: ('nowcast' | 'forecast')[] = v.kind === 'model' ? ['nowcast', 'forecast'] : ['nowcast'];
            for (const mode of modes) {
                let loss: number | undefined, saved = false;
                if (v.kind === 'plain') loss = plainLoss(v, fit.fit.b, inp.rows, start.t, start.fc, test.t);
                else if (v.kind === 'copy') {
                    // what SWG Assist's own calculation expected a minute before the test, knowing the tests up to the start (as its projection log does)
                    const proj = this.projectorFor(inp);
                    const p = proj ? await proj(test.t - 60000, start.t + 1000) : undefined;
                    let fcEnd = p && p.reading.t === start.t ? p.fc : undefined;
                    if (p && typeof fcEnd === 'number' && v.steadyFc) {
                        // the per-FC copy: what SWG Assist's calculation expected, moved by what the burn per ppm of FC changes over the gap
                        const ref = this.copyFcRef(inp, start.t);
                        const d = typeof ref === 'number' ? this.copyFcDelta(inp, p.burn, p.weight, ref, start.t, start.fc, test.t) : undefined;
                        fcEnd = typeof d === 'number' ? Math.max(0, fcEnd + d) : undefined;
                    }
                    loss = typeof fcEnd === 'number' ? start.fc + gen - (fcEnd + (v.dilution ? this.liveDilutionAdj(inp, start.t, start.fc, test.t) : 0)) : undefined;
                }
                else if (mode === 'forecast') {
                    const f = this.forecastAt(inp, fit);
                    saved = !!(f && f.hours);
                    loss = f ? projectLoss(v, fit.fit, inp.rows, inp.cyaSrc, fit.t, start.t, start.fc, test.t, f) : undefined;
                }
                else loss = projectLoss(v, fit.fit, inp.rows, inp.cyaSrc, fit.t, start.t, start.fc, test.t);
                if (typeof loss !== 'number' || !isFinite(loss)) continue;
                const proj = start.fc + gen - loss;
                const days = (test.t - start.t) / DAY_MS;
                const row: BenchScoreRow = {
                    t: test.t, id: v.id, v: v.version, horizon: horizon, mode: mode, t1: start.t, f1: start.fc, test: test.fc,
                    proj: Math.round(proj * 100) / 100, miss: Math.round((test.fc - proj) * 100) / 100, days: Math.round(gapDays({ t1: start.t, t2: test.t }) * 100) / 100, fitAt: fit.t
                };
                // the sun's share of the projected loss: what is left after the steady demand (and the rain wash-in); not for a steady burn per ppm of
                // FC, whose size depends on the FC path inside the gap
                if (v.kind === 'model' && !fit.fit.fallback && !v.steadyFc && loss > 0) row.sunShare = round(Math.max(0, Math.min(1, 1 - fit.fit.b * days / loss)));
                if (saved) row.wx = 'saved';
                if (v.kind === 'model' && fit.fit.fallback) row.fallback = true;
                this.markRow(row, inp, gen);
                if (replay) row.replay = true;
                out.push(row);
            }
        }
        return out;
    }

    // What a forecast knew at a frozen fit: the weather forecast saved at that check (sun, rain and the water balance by hour) when there is one,
    // and the recent clearness. Undefined when it knows neither.
    private forecastAt(inp: ReturnType<AutoSwgBench['gatherInputs']>, fit: BenchFitRow) {
        const w = this.waterOptions(inp.gallons);
        const ws = this.waterSettingsAt(inp, fit.t);
        return forecastFor(forecastAt(fit.t), fit.clearness, w ? w.depth : 0, waterTempBefore(inp.rows, fit.t), ws.evapScale, ws.rainFactor);
    }
    // The water settings in force at t: fitted from the level readings known then when there are enough, else the entered ones.
    private waterSettingsAt(inp: ReturnType<AutoSwgBench['gatherInputs']>, t: number): WaterSettings {
        let ws: WaterSettings | undefined;
        try { ws = inp.cyaPathAt(Math.min(t, Date.now())).waterSettings; } catch (err) { ws = undefined; }
        return ws || this.getSettings().water;
    }
    // A live variant with dilution: what the water balance adds to SWG Assist's projection over a gap. SWG Assist's burn average already holds the
    // dilution of its window, so only the gap's dilution beyond that average counts (the 14-day average less its net of dilution).
    private liveDilutionAdj(inp: ReturnType<AutoSwgBench['gatherInputs']>, t1: number, f1: number, t2: number): number {
        const gross = plainRate(inp.intervals, t1, 14), net = plainRate(inp.intervals, t1, 14, iv => intervalDilution(iv, inp.rows));
        const avg = typeof gross === 'number' && typeof net === 'number' ? gross - net : 0;
        return -(dilutionLoss(inp.rows, t1, t2, () => f1) - avg * (t2 - t1) / DAY_MS);
    }
    private liveScores(v: BenchVariant, inp: ReturnType<AutoSwgBench['gatherInputs']>, have: Set<string>, since: number): BenchScoreRow[] {
        const out: BenchScoreRow[] = [];
        const points = projectionLog.read(Math.ceil((Date.now() - since) / DAY_MS) + 1).filter(p => p.kind === 'reading');
        for (let k = 1; k < inp.readings.length; k++) {
            const test = inp.readings[k];
            if (test.t < since || have.has(`${v.id}|${v.version}|${test.t}|next|live`)) continue;
            const p = points.find(x => x.t === test.t);
            if (!p) continue;
            const start = inp.readings[k - 1];
            const adj = v.dilution ? round(this.liveDilutionAdj(inp, start.t, start.fc, test.t)) : 0;
            const proj = round(p.fc + adj);
            const row: BenchScoreRow = { t: test.t, id: v.id, v: v.version, horizon: 'next', mode: 'live', t1: start.t, f1: start.fc, test: test.fc, proj: proj, miss: Math.round((test.fc - proj) * 100) / 100, days: Math.round(gapDays({ t1: start.t, t2: test.t }) * 100) / 100 };
            if (v.dilution) row.adj = adj;
            this.markRow(row, inp, generationBetween(inp.rows, start.t, test.t));
            out.push(row);
        }
        return out;
    }
    // The live rows of the last SCORE_DAYS days follow SWG Assist's projection points (see syncLiveRows); the file is rewritten only when one changed.
    private syncLiveScores(now: number) {
        const since = now - SCORE_DAYS * DAY_MS;
        const points = projectionLog.read(Math.ceil((Date.now() - since) / DAY_MS) + 1).filter(p => p.kind === 'reading');
        if (!points.length) return;
        const rows = this.readRows<BenchScoreRow>(SCORES_FILE);
        const n = syncLiveRows(rows.filter(r => r && r.t >= since), points, this.getSettings().scoring);
        if (!n) return;
        this.writeAllRows(SCORES_FILE, rows);
        logger.info(`SWG Assist bench: ${n} live score${n === 1 ? '' : 's'} updated to SWG Assist's projection as it is worked out now.`);
    }
    // The chlorine credited over a scored pair, its input coverage, and its flags under today's settings.
    private markRow(row: BenchScoreRow, inp: ReturnType<AutoSwgBench['gatherInputs']>, gen: number) {
        row.gen = round(gen);
        row.cov = round(spanCoverage(inp.rows, row.t1, row.t, inp.starts), 3);
        const f = scoreFlags(row, this.getSettings().scoring);
        if (f.length) row.flags = f;
    }

    // At an automatic check: every enabled variant version freezes its fit. Queued (see enqueue); never throws.
    // After SWG Assist's check (and its apply): every model not retired is fitted and logged, but for the ones SWG Assist asked for before its calculation
    // at this check (estimateAt), which were done then; and the rest of the check (the CYA advice, the live scores, the pH check).
    public onCheck(now: number = Date.now()): Promise<void> {
        if (!this.getSettings().enabled || !this.gateOpen()) return Promise.resolve();
        const done = this.estimated && Math.abs(now - this.estimated.at) < ESTIMATE_COVERS_MS ? Array.from(this.estimated.ids) : [];
        this.estimated = undefined;
        return this.enqueue('check', () => this.runCheck(now, { skip: done }).then(() => undefined)).then(() => this.enqueueBoard());
    }
    // SWG Assist's active model (FC model contract 1.2): before SWG Assist works out its %, that one variant (the active model, or the backup when the
    // active one could not be used) is fitted now and its run logged, so it starts from what is known now (the newest test, the cell's output up to
    // now); then that run's control input and its line from asOf on. Every other model waits for the check after the apply (onCheck). A variant of
    // kind 'live' (SWG Assist's own projection) cannot drive SWG Assist: it is made from SWG Assist's own runs.
    private estimated: { at: number; ids: Set<string> } | undefined;
    public async estimateAt(asOf: number, variant?: string): Promise<Estimate> {
        const s = this.getSettings();
        if (!s.enabled) return { unavailable: 'the Model Bench is off' };
        if (!this.gateOpen()) return { unavailable: 'the Model Bench is waiting for enough history' };
        const v = s.variants.find(x => x.id === variant && !x.retired);
        if (!v) return { unavailable: `the bench has no model ${variant} (or it is retired)` };
        if (v.kind === 'live') return { unavailable: `${variant} is SWG Assist's own projection, so it cannot stand in for it` };
        let failed: string | undefined;
        await this.enqueue(`estimate ${v.id}`, async () => { failed = await this.runCheck(asOf, { only: [v.id] }); });
        if (!this.estimated || Math.abs(asOf - this.estimated.at) >= ESTIMATE_COVERS_MS) this.estimated = { at: asOf, ids: new Set<string>() };
        this.estimated.ids.add(v.id);
        if (failed) return { unavailable: `the bench's check failed: ${failed}` };
        const ci = this.controlInputOf(asOf, v.id);
        if (!ci) return { unavailable: `${v.id} made no run (it needs a fit and a test within ${FC_MAX_READING_AGE_DAYS} days)` };
        const r = this.fcRuns(v.id, asOf - DAY_MS, asOf).filter(x => x.run <= asOf).pop();
        if (r && r.v !== v.version) return { unavailable: `${v.id} has no run at its version ${v.version} yet` };
        const points = r ? (r.points as [number, number][]).filter(p => p[0] >= asOf).map(p => ({ t: p[0], fc: p[1] })) : [];
        return Object.assign({}, ci, { version: v.version, points: points });
    }
    // A check at `now`: the variants fitted and their runs logged, `only` those (before SWG Assist's calculation, with nothing else), or all not retired
    // but `skip` with the rest of the check. Returns why it failed, or undefined.
    private async runCheck(now: number, opts: { only?: string[]; skip?: string[] } = {}): Promise<string | undefined> {
        const s = this.getSettings();
        const only = opts.only ? new Set(opts.only) : undefined, skip = new Set(opts.skip || []);
        const mine = (v: BenchVariant) => !v.retired && (only ? only.has(v.id) : !skip.has(v.id));
        try {
            // the weather forecast as known at this check, for the forecast scores of the tests to come and the projections ahead (never throws)
            const loc: any = host().config.location();
            { const f = forecastSource(); if (f) await f.refresh(loc && loc.latitude, loc && loc.longitude, now); }
            const from = now - (this.maxFitDays() + 20) * DAY_MS;
            await this.warmFor(from, now);
            const inp = await this.gatherInputsAsync(from, now);
            await yieldIfDue();
            const rows: BenchFitRow[] = [];
            for (const v of s.variants) {
                if (!mine(v)) continue;
                try { const r = await this.fitAt(v, inp, now, false); if (r) rows.push(r); }
                catch (err) { logger.warn(`SWG Assist bench: could not fit ${v.id} v${v.version}: ${err && err.message}`); }
                await yieldIfDue();
            }
            this.appendRows(FITS_FILE, rows);
            if (only) {
                try { await this.fcProjections(inp, rows, now, mine); }
                catch (err) { logger.warn(`SWG Assist bench: the FC projections failed: ${err && err.message}`); }
                return undefined;
            }
            // advice rule 3: the burn of the last two weeks with CYA left free, against the main variant's fit
            try {
                const main = this.mainVariant();
                const f = main && rows.find(r => r.id === main.id && r.v === main.version);
                if (main && f && f.fit) {
                    const d = modelDrift(main, f.fit, inp.intervals.filter(iv => !inp.skipFit(iv)), inp.rows, cyaFor(main, inp.cyaSrc, now), now);
                    this.appendRows(CYA_FILE, [Object.assign({ kind: 'drift', id: main.id, v: main.version }, d)]);
                }
            }
            catch (err) { logger.warn(`SWG Assist bench: the CYA drift check failed: ${err && err.message}`); }
            await yieldIfDue();
            this.refreshAdvice(inp, now);
            await yieldIfDue();
            // the projection points may have been worked out again since the last check (see syncLiveRows)
            try { this.syncLiveScores(now); }
            catch (err) { logger.warn(`SWG Assist bench: updating the live scores failed: ${err && err.message}`); }
            await yieldIfDue();
            await this.chemCheck(now);
            await yieldIfDue();
            try { await this.fcProjections(inp, rows, now, mine); }
            catch (err) { logger.warn(`SWG Assist bench: the FC projections failed: ${err && err.message}`); }
            this.lastCheck = now;
            this.lastError = undefined;
            return undefined;
        }
        catch (err) {
            const why = (err && err.message) || String(err);
            if (!only) this.lastError = why;
            logger.warn(`SWG Assist bench: the check${only ? ` for ${Array.from(only).join(', ')}` : ''} failed: ${why}`);
            return why;
        }
    }
    // The variants whose projections are logged for the History panel: every one not retired (SWG Assist's own projection, the bench's copy of its
    // calculation, the plain averages and the models, with and without the water balance).
    public fcVariants(): BenchVariant[] { return this.getSettings().variants.filter(v => !v.retired); }
    // SWG Assist's burn window (its windowDays setting), for the short name of its projection.
    public liveWindowDays(): number { return liveWindowDays(); }
    // The day models and the liquid chlorine of a set of inputs, for the copy of SWG Assist's calculation (made once per set). Undefined without the
    // pool's location.
    private copyCtxs = new WeakMap<object, { dm: (t: number) => any; adds: { t: number; ppm: number }[] }>();
    private copyCtx(inp: ReturnType<AutoSwgBench['gatherInputs']>) {
        inp = ((inp as any).base || inp);
        const c = this.copyCtxs.get(inp);
        if (c) return c;
        const loc: any = host().config.location();
        if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return undefined;
        const made = { dm: dayModels(loc.latitude, loc.longitude), adds: inp.sources.chlorine.map(x => ({ t: x.ts, ppm: x.ppm })) };
        this.copyCtxs.set(inp, made);
        return made;
    }
    // The dilution a day a 14-day burn average already holds (the gross average less its net of dilution), as of t.
    private avgDilution(inp: ReturnType<AutoSwgBench['gatherInputs']>, t: number): number {
        const gross = plainRate(inp.intervals, t, 14), net = plainRate(inp.intervals, t, 14, iv => intervalDilution(iv, inp.rows));
        return typeof gross === 'number' && typeof net === 'number' ? gross - net : 0;
    }
    // The line of a run that drove SWG Assist (FC model contract 1.3, for SWG Assist's projection log): the variant's fit frozen at that check (`run`, a
    // non-replay fit row at `version`), from the test the run started from, through what the cell made since. The copy asks SWG Assist's own
    // calculation at each time knowing the tests up to the start (as its scores do); the plain averages and the models follow their paths.
    public async lineAt(variant: string, version: number, run: number, times: number[]): Promise<{ t: number; fc: number }[] | { unavailable: string }> {
        const v = this.getSettings().variants.find(x => x.id === variant);
        if (!v) return { unavailable: `the bench has no model ${variant}` };
        const fit = this.readRows<BenchFitRow>(FITS_FILE).find(r => !r.replay && r.id === variant && r.v === version && r.t === run);
        if (!fit || !fit.fit) return { unavailable: `${variant} v${version} has no fit from the check of ${new Date(run).toISOString()}` };
        const want = times.filter(t => typeof t === 'number' && isFinite(t)).sort((a, b) => a - b);
        if (!want.length) return [];
        const to = Math.max(run, want[want.length - 1]);
        const from = Math.min(run, want[0]) - (this.maxFitDays() + 20) * DAY_MS;
        await this.warmFor(from, to);
        const inp = await this.gatherInputsAsync(from, to);
        const start = typeof fit.fit.from === 'number' ? inp.readings.find(r => r.t === fit.fit.from) : inp.readings.filter(r => r.t <= run).pop();
        if (!start) return { unavailable: `the test ${variant}'s run started from is not in the inputs` };
        const at = want.filter(t => t >= start.t);
        const out: { t: number; fc: number }[] = [];
        if (v.kind === 'copy') {
            const proj = this.projectorFor(inp);
            // the per-FC copy: SWG Assist's own line moved by what the burn per ppm of FC changes since the test (as its scores and runs are)
            const ref = v.steadyFc ? (typeof fit.fit.fcRef === 'number' ? fit.fit.fcRef : this.copyFcRef(inp, start.t)) : undefined;
            if (v.steadyFc && typeof ref !== 'number') return { unavailable: `${variant} has no mean FC for its burn window at the test it started from` };
            if (!proj) return { unavailable: 'SWG Assist\'s calculation is not set up yet' };
            for (const t of at) {
                const p: any = t === start.t ? { fc: start.fc, reading: { t: start.t } } : await proj(t, start.t + 1000);
                if (!p || p.reading.t !== start.t) continue;
                let fc = p.fc + (v.dilution && t > start.t ? this.liveDilutionAdj(inp, start.t, start.fc, t) : 0);
                if (typeof ref === 'number' && t > start.t) {
                    const d = this.copyFcDelta(inp, p.burn, p.weight, ref, start.t, start.fc, t);
                    if (typeof d !== 'number') continue;
                    fc += d;
                }
                out.push({ t: t, fc: Math.round(Math.max(0, fc) * 100) / 100 });
                await yieldIfDue();
            }
            return out;
        }
        if (v.kind === 'live') return { unavailable: `${variant} is SWG Assist's own projection` };
        const pts: [number, number][] = [[start.t, start.fc]];
        const trace = (t: number, fc: number) => { pts.push([t, fc]); };
        const end = at[at.length - 1];
        if (v.kind === 'plain' || fit.fit.fallback) plainPath(v, fit.fit.b, inp.rows, start.t, start.fc, end, i => inp.rows[i].dil, trace);
        else projectLoss(v, fit.fit, inp.rows, inp.cyaSrc, fit.t, start.t, start.fc, end, undefined, trace);
        const last = pts[pts.length - 1][0];
        for (const t of at) {
            if (t > last) break;
            const fc = fcAtPoints(pts, t);
            if (typeof fc === 'number') out.push({ t: t, fc: Math.round(fc * 100) / 100 });
        }
        return out;
    }
    // A replay's inputs with each hour's dilution from the water balance as it was known at asOf (the water log entries, salt additions and CYA tests
    // logged by then, and the rain factor fitted from them), not as it is known now; everything else is the same inputs. The last few are kept.
    private knownAt: { inp: object; asOf: number; x: any }[] = [];
    private asKnownAt(inp: ReturnType<AutoSwgBench['gatherInputs']>, asOf: number): ReturnType<AutoSwgBench['gatherInputs']> {
        const hit = this.knownAt.find(k => k.inp === inp && k.asOf === asOf);
        if (hit) return hit.x;
        const bal = inp.cyaPathAt(Math.min(asOf, Date.now())).water;
        const rows = inp.rows.map(r => Object.assign({}, r, { dil: bal ? balanceFactor(bal, r.t - HOUR_MS, r.t) : undefined }));
        const x: any = Object.assign({}, inp, { rows: rows, base: (inp as any).base || inp });
        this.knownAt.push({ inp: inp, asOf: asOf, x: x });
        if (this.knownAt.length > 4) this.knownAt.shift();
        return x;
    }
    // SWG Assist's own calculation (host shared swgAssistProjector), one data snapshot per input set. Undefined before njsPC has set it up.
    private projectors = new WeakMap<object, ((asOf: number, dataAsOf?: number) => Promise<any>) | null>();
    private projectorFor(inp: ReturnType<AutoSwgBench['gatherInputs']>) {
        inp = ((inp as any).base || inp);
        if (!this.projectors.has(inp)) {
            let p: any = null;
            try { const sh: any = host().shared; p = sh && typeof sh.swgAssistProjector === 'function' ? sh.swgAssistProjector() || null : null; } catch (err) { p = null; }
            this.projectors.set(inp, p);
        }
        return this.projectors.get(inp) || undefined;
    }
    // The copy's FC from (t1, f1) to t2 with a frozen fit (livePath); `dilAt` is used only by a copy with the water balance. Undefined without the
    // pool's location.
    private copyPath(v: BenchVariant, inp: ReturnType<AutoSwgBench['gatherInputs']>, rows: BenchHour[], fit: Fit, t1: number, f1: number, t2: number,
        dilAt: (i: number) => number | undefined, trace: (t: number, fc: number) => void): number | undefined {
        const ctx = this.copyCtx(inp);
        if (!ctx || typeof fit.w !== 'number') return undefined;
        if (v.steadyFc && typeof fit.fcRef !== 'number') return undefined;
        return livePath(rows, ctx.dm, fit.b, fit.w, t1 < t2 ? ctx.adds : [], t1, f1, t2, v.dilution ? dilAt : undefined, fit.avgDil || 0, trace, v.steadyFc ? fit.fcRef : undefined);
    }
    // The per-FC copy's reference FC as of a test at t1: the mean FC of SWG Assist's burn window (its windowDays) over the intervals known by then.
    private copyFcRef(inp: ReturnType<AutoSwgBench['gatherInputs']>, t1: number): number | undefined {
        return windowFc(inp.intervals, t1 + 1000, liveWindowDays());
    }
    // What the burn per ppm of FC changes in SWG Assist's own line from (t1, f1) to t2: SWG Assist's rule (livePath) with its burn and weight, per
    // ppm of FC (fcRef), less the same with its flat burn. Added to the calculation's own FC, so all else stays its own. Undefined without the location.
    private copyFcDelta(inp: ReturnType<AutoSwgBench['gatherInputs']>, burn: number, weight: number, fcRef: number, t1: number, f1: number, t2: number): number | undefined {
        const ctx = this.copyCtx(inp);
        if (!ctx) return undefined;
        if (!(t2 > t1)) return 0;
        const none = () => undefined;
        const perFc = livePath(inp.rows, ctx.dm, burn, weight, ctx.adds, t1, f1, t2, undefined, 0, none, fcRef);
        const flat = livePath(inp.rows, ctx.dm, burn, weight, ctx.adds, t1, f1, t2, undefined, 0, none);
        return perFc - flat;
    }
    // SWG Assist's own line at `now` (the exact model): the run in force as SWG Assist logged it (the test it started from, its apply and its
    // hourly points up to now), then ahead by SWG Assist's own rule (livePath) with that calculation's numbers, its burn average and its weight.
    // With the water balance the past points take what the water balance adds beyond the dilution its average holds (as liveScores does), and the
    // way ahead follows the forecast's. b24 is the calculation's burn (what range control uses); with the water balance it is the line's.
    private exactLine(v: BenchVariant, inp: ReturnType<AutoSwgBench['gatherInputs']>, rows: BenchHour[], now: number, ahead: number,
        dilAhead: (i: number) => number | undefined): { pts: [number, number][]; from: number; b24?: number } | undefined {
        const ctx = this.copyCtx(inp);
        if (!ctx) return undefined;
        const points = projectionLog.read(FC_MAX_READING_AGE_DAYS + 2).filter(p => p.kind !== 'before' && p.run <= now && p.t <= now);
        if (!points.length) return undefined;
        const run = points.reduce((m, p) => Math.max(m, p.run), -Infinity);
        const rec = readAutoSwgHistory().find((r: any) => r && r.source === 'auto' && typeof r.appliedAt === 'string' && new Date(r.appliedAt).getTime() === run);
        const o = rec && rec.outputs;
        // the burn of whatever drove the run: the built-in calculation's, or the active model's (the projection log is that run's line either way)
        const burn = o && typeof o.avgConsumptionPpmPerDay === 'number' ? o.avgConsumptionPpmPerDay : undefined;
        if (typeof burn !== 'number') return undefined;
        const weight = typeof o.projectionWeight === 'number' ? o.projectionWeight : simSettingsFrom(host().config.autoSwg()).projectionWeight;
        const mine = points.filter(p => p.run === run).sort((a, b) => a.t - b.t);
        const reading = o.mostRecentFc && typeof o.mostRecentFc.value === 'number' ? { t: new Date(o.mostRecentFc.ts).getTime(), fc: o.mostRecentFc.value } : undefined;
        const pts: [number, number][] = [];
        if (reading && isFinite(reading.t) && (!mine.length || reading.t < mine[0].t)) pts.push([reading.t, reading.fc]);
        for (const p of mine) if (!pts.length || p.t > pts[pts.length - 1][0]) pts.push([p.t, p.fc]);
        if (!pts.length) return undefined;
        const [t1, f1] = pts[0];
        const avgDil = v.dilution ? this.avgDilution(inp, t1) : 0;
        if (v.dilution) for (const p of pts) p[1] = Math.max(0, p[1] - (dilutionLoss(rows, t1, p[0], () => f1) - avgDil * (p[0] - t1) / DAY_MS));
        for (const p of pts) p[1] = Math.round(p[1] * 100) / 100;
        const [tl, fl] = pts[pts.length - 1];
        livePath(rows, ctx.dm, burn, weight, [], tl, fl, ahead, v.dilution ? dilAhead : undefined, avgDil, (t, fc) => { pts.push([t, Math.round(fc * 100) / 100]); });
        return { pts: pts, from: t1, b24: v.dilution ? undefined : Math.round(burn * 100) / 100 };
    }
    // Each such variant's FC from the last reading through the check and FC_AHEAD_DAYS ahead, with the fits just frozen, appended to FC_RUNS_FILE.
    private fcTrimmedAt = 0;
    // Async: the event loop is given back between variants (2026-12-07: twenty variants in one go held njsPC 2.2 to 2.4 s on the Pi at each check).
    private async fcProjections(inp: ReturnType<AutoSwgBench['gatherInputs']>, fits: BenchFitRow[], now: number, which: (v: BenchVariant) => boolean = () => true, mark?: any, sink?: any[]): Promise<void> {
        const last = inp.readings.filter(r => r.t <= now).pop();
        if (!last || now - last.t > FC_MAX_READING_AGE_DAYS * DAY_MS) return;
        const ahead = now + FC_AHEAD_DAYS * DAY_MS;
        // the hours ahead make what the SWG % in force at the check makes (the SWG entry then), not a repeat of the day before; only the rows up to
        // the check (a redraw of an earlier check gathers rows to today)
        const upTo = inp.rows.length && inp.rows[inp.rows.length - 1].t > now ? inp.rows.filter(r => r.t <= now) : inp.rows;
        const rows = extendRows(upTo, Math.floor(ahead / HOUR_MS) * HOUR_MS, swgPlanAt(inp.sources.swgEntries.filter((e: any) => e.ts <= now), now));
        // the weather that happened reaches only to the last hour the station has reported (a daylight hour with no sun yet would stop a model);
        // from there on the forecast takes over
        let seen = last.t;
        for (const r of inp.rows) { if (r.t > now) break; if (r.t > last.t && (typeof r.sun === 'number' || !(r.clear > 20))) seen = r.t; }
        const out: any[] = [];
        for (const v of this.fcVariants()) {
            if (!which(v)) continue;
            await yieldIfDue();
            const c = v.kind === 'live' ? recentClearness(inp.rows, now) : undefined;
            const fr: BenchFitRow | undefined = v.kind === 'live' ? Object.assign({ t: now, id: v.id, v: v.version }, typeof c === 'number' ? { clearness: Math.round(c * 1000) / 1000 } : {})
                : fits.find(f => f.id === v.id && f.v === v.version);
            if (!fr || (v.kind !== 'live' && !fr.fit)) continue;
            let pts: [number, number][] = [[last.t, last.fc]];
            const trace = (t: number, fc: number) => { pts.push([t, Math.round(fc * 100) / 100]); };
            const fcst = this.forecastAt(inp, fr);
            const fhours = fcst && fcst.hours;
            const dilAhead = (i: number) => { const h = fhours ? fhours.get(rows[i].t) : undefined; return h ? h.dil : undefined; };
            if (v.kind === 'live') {
                const x = this.exactLine(v, inp, rows, now, ahead, dilAhead);
                if (!x) continue;
                pts = x.pts;
                const f0 = fcAtPoints(pts, now), f1 = fcAtPoints(pts, now + DAY_MS);
                const b24 = typeof x.b24 === 'number' ? x.b24 : typeof f0 === 'number' && typeof f1 === 'number' ? Math.round((f0 + generationBetween(rows, now, now + DAY_MS) - f1) * 100) / 100 : undefined;
                out.push({ t: now, kind: 'run', run: now, id: v.id, v: v.version, from: x.from, wx: fhours ? 'saved' : 'clearness', b24: b24, points: pts });
                continue;
            }
            if (v.kind === 'copy') {
                // SWG Assist's own FC now (the fit), reached from the test along the fit's burn and weight (the hours in between are drawn, not
                // calculated), then ahead by SWG Assist's rule from there
                const f = fr.fit;
                if (typeof f.fcNow !== 'number' || f.from !== last.t) continue;
                if (typeof this.copyPath(v, inp, rows, f, last.t, last.fc, now - 1, i => rows[i].dil, trace) !== 'number') continue;
                const fcNow = Math.max(0, f.fcNow + (v.dilution ? this.liveDilutionAdj(inp, last.t, last.fc, now) : 0));
                pts.push([now, Math.round(fcNow * 100) / 100]);
                this.copyPath(v, inp, rows, f, now, fcNow, ahead, dilAhead, trace);
                // b24: the calculation's own burn, what range control uses (with the water balance, the line's)
                // (the per-FC copy: its burn at the FC now)
                const b24 = v.steadyFc && typeof f.fcRef === 'number' ? f.b * fcNow / f.fcRef : f.b;
                if (!v.dilution) { out.push({ t: now, kind: 'run', run: now, id: v.id, v: v.version, from: last.t, wx: fhours ? 'saved' : 'clearness', b24: Math.round(b24 * 100) / 100, points: pts }); continue; }
            }
            else if (v.kind === 'plain' || fr.fit.fallback) {
                const rate = fr.fit.b;
                const fcNow = plainPath(v, rate, rows, last.t, last.fc, now, i => rows[i].dil, trace);
                plainPath(v, rate, rows, now, fcNow, ahead, dilAhead, trace);
            }
            else {
                if (typeof projectLoss(v, fr.fit, rows, inp.cyaSrc, now, last.t, last.fc, seen, undefined, trace) !== 'number') continue;
                const fcNow = pts[pts.length - 1][1];
                if (fcst) projectLoss(v, fr.fit, rows, inp.cyaSrc, now, seen, fcNow, ahead, fcst, trace);
            }
            // b24: the burn over the day after the check (the FC the run loses less what the rows say is made), for SWG Assist's shadow model
            const f0 = fcAtPoints(pts, now), f1 = fcAtPoints(pts, now + DAY_MS);
            const b24 = typeof f0 === 'number' && typeof f1 === 'number' ? Math.round((f0 + generationBetween(rows, now, now + DAY_MS) - f1) * 100) / 100 : undefined;
            // t as well as run: the file's trim keeps rows by t
            out.push({ t: now, kind: 'run', run: now, id: v.id, v: v.version, from: last.t, wx: fhours ? 'saved' : 'clearness', b24: b24, points: pts });
        }
        if (mark) out.forEach(r => Object.assign(r, mark));
        if (sink) { sink.push(...out); return; }
        this.appendRows(FC_RUNS_FILE, out);
        if (now - this.fcTrimmedAt > 7 * DAY_MS) { this.fcTrimmedAt = now; await this.rewriteRowsAsync(FC_RUNS_FILE, r => r.run >= now - FC_KEEP_DAYS * DAY_MS); }
    }
    // A redraw: each model's FC projection worked out again, on the fits frozen at a check and the inputs as they are now (the SWG % in force,
    // the saved forecast, the tests); no fit, no score, no advice. Without `since`: one run now, on the last check's fits. With `since`: the runs of
    // every check since then are replaced, each worked out again at its own check with that check's fits, the SWG % then and the rows up to it
    // (the data as logged now, today's code). The runs are marked redraw. Queued; asked twice while waiting, once.
    // 2026-12-06: after a fix the lines stayed as the checks had drawn them (the hours ahead repeating the day before) until the next check.
    public lastRedraw: number | undefined;
    // phase: 'reading' while the inputs are gathered (most of a redraw's time: about 10 s on the Pi, with done still 0), then 'drawing' (2026-12-07:
    // the progress sat at 0 of 136 for that time and then jumped to finished)
    public redrawState: { running: boolean; phase?: 'reading' | 'drawing'; done?: number; total?: number; since?: number; finishedAt?: number } = { running: false };
    public redraw(since?: number, now: number = Date.now()): Promise<void> {
        return this.enqueue('redraw', async () => {
            const fits = this.readRows<BenchFitRow>(FITS_FILE).filter(f => f && !f.replay && f.t <= now);
            const start = typeof since === 'number' && since < now ? since : now;
            const checks = typeof since === 'number' ? Array.from(new Set(fits.filter(f => f.t >= start).map(f => f.t))).length : 1;
            this.redrawState = { running: true, phase: 'reading', done: 0, total: checks, since: typeof since === 'number' ? since : undefined };
            try {
                const from = start - (this.maxFitDays() + 20) * DAY_MS;
                await this.warmFor(from, now);
                const inp = await this.gatherInputsAsync(from, now);
                await yieldIfDue();
                this.redrawState.phase = 'drawing';
                if (typeof since !== 'number') {
                    const latest = new Map<string, BenchFitRow>();
                    for (const f of fits) { const k = f.id + '|' + f.v, o = latest.get(k); if (!o || f.t >= o.t) latest.set(k, f); }
                    this.redrawState.total = 1;
                    await this.fcProjections(inp, Array.from(latest.values()), now, v => !v.retired, { redraw: true });
                    this.redrawState.done = 1;
                }
                else {
                    // the checks since then: the times fits were frozen (live, not replay)
                    const times = Array.from(new Set(fits.filter(f => f.t >= start).map(f => f.t))).sort((a, b) => a - b);
                    this.redrawState.total = times.length;
                    const out: any[] = [];
                    const keep = this.readRows<any>(FC_RUNS_FILE).filter(r => !(r.kind === 'run' && r.run >= start && r.run <= now));
                    for (const t of times) {
                        const at = fits.filter(f => f.t === t);
                        await this.fcProjections(inp, at, t, v => !v.retired, { redraw: true }, out);
                        this.redrawState.done = (this.redrawState.done || 0) + 1;
                        await yieldIfDue();
                    }
                    this.writeAllRows(FC_RUNS_FILE, keep.concat(out).sort((a, b) => (a.run || a.t) - (b.run || b.t)));
                    logger.info(`SWG Assist bench: redrew the FC projections of ${times.length} check${times.length === 1 ? '' : 's'} since ${new Date(start).toISOString()} (${out.length} runs).`);
                }
                this.lastRedraw = now;
            }
            finally { this.redrawState.running = false; this.redrawState.finishedAt = Date.now(); }
        });
    }
    // The logged FC projection runs of a variant id (any version) that reach into [from, to].
    public fcRuns(id: string, from: number, to: number): any[] {
        return this.readRows<any>(FC_RUNS_FILE).filter(r => r.kind === 'run' && r.id === id && r.run >= from - (FC_AHEAD_DAYS + FC_MAX_READING_AGE_DAYS) * DAY_MS && r.run <= to).sort((a, b) => a.run - b.run);
    }
    // The logged runs of a variant (the main one when none is named) in the FC model contract's shape (HostApi FcProjection), made in [from, to].
    public projectionRunsOf(from: number, to: number, variant?: string): FcProjection[] {
        const id = variant || (this.mainVariant() || ({} as any)).id;
        if (!id) return [];
        return this.fcRuns(id, from, to).filter(r => r.run >= from && r.run <= to && Array.isArray(r.points) && r.points.length).map(r => ({
            model: 'model.fc.bench', variant: r.id, version: r.v, run: r.run, start: { t: r.points[0][0], fc: r.points[0][1] },
            points: r.points.map((p: [number, number]) => ({ t: p[0], fc: p[1] }))
        }));
    }
    // The FC model contract's control input (1.1): from the newest logged run of the variant made at or before asOf, its FC at asOf and its burn
    // over the day after the run. It only reads what was kept, so it returns at once; SWG Assist judges its age and its starting reading.
    public controlInputOf(asOf: number, variant?: string): ControlInput | undefined {
        const id = variant || (this.mainVariant() || ({} as any)).id;
        if (!id) return undefined;
        const r = this.fcRuns(id, asOf - FC_AHEAD_DAYS * DAY_MS, asOf).filter(x => x.run <= asOf && Array.isArray(x.points) && x.points.length).pop();
        if (!r) return undefined;
        const fcNow = fcAtPoints(r.points, asOf);
        return {
            run: r.run, fromReading: { t: r.points[0][0], fc: r.points[0][1] }, fcNow: typeof fcNow === 'number' ? fcNow : NaN,
            burnPerDay: typeof r.b24 === 'number' ? r.b24 : NaN, horizonHours: Math.round((r.points[r.points.length - 1][0] - r.run) / HOUR_MS), basis: `${r.id} v${r.v}`
        };
    }
    private mainVariant(): BenchVariant | undefined {
        const vs = this.getSettings().variants.filter(v => !v.retired && v.kind === 'model');
        return vs.find(v => v.id === MAIN_VARIANT) || vs.find(v => v.cya === 'path') || vs[0];
    }

    // ------------------------------------------------------------ CYA

    // The CYA test advice as of now, set on state.autoSwg.benchCyaAdvice (and emitted) when it changed. Never throws.
    private lastAdvice: CyaAdvice | undefined;
    private refreshAdvice(inp: ReturnType<AutoSwgBench['gatherInputs']>, now: number) {
        try {
            const main = this.mainVariant();
            const drift = this.readRows<any>(CYA_FILE).filter(r => r.kind === 'drift' && (!main || (r.id === main.id && r.v === main.version))) as BenchDriftRow[];
            const misses = main ? this.currentScores()
                .filter(r => !r.replay && r.id === main.id && r.v === main.version && r.horizon === 'next' && r.mode === 'nowcast')
                .map(r => ({ t: r.t, miss: r.miss, sunShare: r.sunShare })) : [];
            const advice = cyaAdvice(now, inp.cyaPathAt(now), inp.cyaAdds, drift, misses, localDate);
            this.lastAdvice = advice;
            host().publish.advice('cya', advice);
        }
        catch (err) { logger.warn(`SWG Assist bench: the CYA advice failed: ${err && err.message}`); }
    }

    // Records each CYA test not recorded yet (the first time, those of the last BASELINE_DAYS days, as a baseline with no revision), and gives every
    // score since the test before it a revised hindcast with the corrected path. Live scores keep their projection and miss.
    private recordCyaTests(inp: ReturnType<AutoSwgBench['gatherInputs']>, now: number): number {
        const recorded = this.readRows<any>(CYA_FILE).filter(r => r.kind === 'test') as BenchCyaTestRow[];
        const lastT = recorded.reduce((m, r) => Math.max(m, r.t), -Infinity);
        const first = recorded.length === 0;
        const known = inp.cya.filter(c => c.t <= now && c.ppm > 0 && c.t > lastT && (!first || c.t >= now - BASELINE_DAYS * DAY_MS)).sort((a, b) => a.t - b.t);
        if (!known.length) return 0;
        const after = inp.cyaPathAt(now);
        const rule = this.lastAdvice ? this.lastAdvice.rule : (host().publish.currentAdvice('cya') && host().publish.currentAdvice('cya').rule);
        const rows: BenchCyaTestRow[] = [];
        let scores: BenchScoreRow[] | undefined, fits: BenchFitRow[] | undefined, revised = 0;
        const variants = this.getSettings().variants;
        for (const T of known) {
            const before = inp.cyaPathAt(T.t - 1);
            const note = after.notes.find(n => n.t === T.t);
            const row: BenchCyaTestRow = {
                t: T.t, kind: 'test', ppm: T.ppm, projected: round(before.at(T.t), 1), status: note ? note.status : undefined, reason: note ? note.reason : undefined,
                rainKBefore: round(before.rainK, 4), rainKAfter: round(after.rainK, 4), adviceRule: typeof rule === 'number' ? rule : undefined
            };
            if (first) { row.baseline = true; rows.push(row); continue; }
            // the revised hindcast: the scores whose gap starts after the test before this one
            const prev = inp.cya.filter(c => c.t < T.t && c.ppm > 0).sort((a, b) => a.t - b.t).pop();
            const since = prev ? prev.t : T.t - 60 * DAY_MS;
            if (!scores) scores = this.readRows<BenchScoreRow>(SCORES_FILE);
            if (!fits) fits = this.readRows<BenchFitRow>(FITS_FILE).filter(f => !f.replay);
            const corrected: CyaSource = { tests: inp.cya, path: () => after.at };
            let n = 0;
            for (const r of scores) {
                if (r.replay || r.mode !== 'nowcast' || r.t1 < since || r.t > now) continue;
                const v = variants.find(x => x.id === r.id && x.version === r.v);
                if (!v || v.kind !== 'model' || v.cya !== 'path') continue;
                const f = fits.find(x => x.id === r.id && x.v === r.v && x.t === r.fitAt);
                if (!f || !f.fit || f.fit.fallback) continue;
                const loss = projectLoss(v, f.fit, inp.rows, corrected, f.t, r.t1, r.f1, r.t);
                if (typeof loss !== 'number' || !isFinite(loss)) continue;
                const proj = r.f1 + generationBetween(inp.rows, r.t1, r.t) - loss;
                r.revisedProj = round(proj); r.revisedMiss = round(r.test - proj); r.revisedAt = T.t;
                n++;
            }
            row.revised = n; revised += n;
            rows.push(row);
        }
        if (scores && revised) this.writeAllRows(SCORES_FILE, scores);
        this.appendRows(CYA_FILE, rows);
        logger.info(`SWG Assist bench: ${rows.length} CYA test${rows.length === 1 ? '' : 's'} recorded${revised ? `, ${revised} revised hindcast${revised === 1 ? '' : 's'}` : ''}.`);
        return rows.length;
    }

    // After new FC readings: every enabled variant version scores each test of the last SCORE_DAYS days it has not scored, with the fit it froze at
    // the last check before the test. Never throws.
    public onReadings(now: number = Date.now()): Promise<void> {
        if (!this.getSettings().enabled || !this.gateOpen()) return Promise.resolve();
        return this.enqueue('readings', () => this.runReadings(now)).then(() => this.enqueueBoard());
    }
    private async runReadings(now: number): Promise<void> {
        const s = this.getSettings();
        try {
            const since = now - SCORE_DAYS * DAY_MS;
            const from = since - (this.maxFitDays() + 20) * DAY_MS;
            await this.warmFor(from, now);
            const inp = await this.gatherInputsAsync(from, now);
            await yieldIfDue();
            const scores = this.readRows<BenchScoreRow>(SCORES_FILE).filter(r => !r.replay);
            const have = new Set(scores.map(r => `${r.id}|${r.v}|${r.t}|${r.horizon}|${r.mode}`));
            const fits = this.readRows<BenchFitRow>(FITS_FILE).filter(r => !r.replay && r.t >= since - 30 * DAY_MS).sort((a, b) => a.t - b.t);
            const fresh: BenchScoreRow[] = [];
            for (const v of s.variants) {
                if (v.retired) continue;
                try {
                    if (v.kind === 'live') { fresh.push(...this.liveScores(v, inp, have, since)); continue; }
                    const mine = fits.filter(f => f.id === v.id && f.v === v.version && f.fit);
                    for (let k = 1; k < inp.readings.length; k++) {
                        const test = inp.readings[k];
                        if (test.t < since || have.has(`${v.id}|${v.version}|${test.t}|next|nowcast`)) continue;
                        let fit: BenchFitRow | undefined;
                        for (const f of mine) { if (f.t < test.t) fit = f; else break; }
                        if (!fit) continue;
                        fresh.push(...(await this.scoreTest(v, inp, k, fit, false)).filter(r => !have.has(`${r.id}|${r.v}|${r.t}|${r.horizon}|${r.mode}`)));
                        await yieldIfDue();
                    }
                }
                catch (err) { if (isAborting()) throw err; logger.warn(`SWG Assist bench: could not score ${v.id} v${v.version}: ${err && err.message}`); }
                await yieldIfDue();
            }
            this.appendRows(SCORES_FILE, fresh);
            if (fresh.length) logger.info(`SWG Assist bench: ${fresh.length} projection score${fresh.length === 1 ? '' : 's'} added.`);
            // A test newer than the one the lines start from: every line is drawn again now, from that test, on each model's last fit (as a redraw of
            // now would). 2026-12-08: the 07:45 apply ran its check 90 s before the archive top-up brought in the 14 ppm test, so every line kept
            // starting from the 16 ppm test of 12-05 until the next check.
            try {
                const newest = inp.readings.filter(r => r.t <= now).pop();
                const drawnFrom = this.readRows<any>(FC_RUNS_FILE).reduce((m, r) => r && r.kind === 'run' && typeof r.from === 'number' ? Math.max(m, r.from) : m, -Infinity);
                if (newest && newest.t > drawnFrom) {
                    const latest = new Map<string, BenchFitRow>();
                    for (const f of fits) { const k = f.id + '|' + f.v, o = latest.get(k); if (!o || f.t >= o.t) latest.set(k, f); }
                    await this.fcProjections(inp, Array.from(latest.values()), now, v => !v.retired, { afterTest: true });
                    logger.info(`SWG Assist bench: the FC projections were drawn again from the new test of ${new Date(newest.t).toISOString()}.`);
                }
            }
            catch (err) { if (isAborting()) throw err; logger.warn(`SWG Assist bench: drawing the projections from the new test failed: ${err && err.message}`); }
            await yieldIfDue();
            try { this.syncLiveScores(now); }
            catch (err) { logger.warn(`SWG Assist bench: updating the live scores failed: ${err && err.message}`); }
            await yieldIfDue();
            try { this.recordCyaTests(inp, now); }
            catch (err) { logger.warn(`SWG Assist bench: recording the CYA tests failed: ${err && err.message}`); }
            await yieldIfDue();
            this.refreshAdvice(inp, now);
            await yieldIfDue();
            await this.chemScore(now);
            this.lastScored = now;
            this.lastError = undefined;
        }
        catch (err) { this.lastError = err && err.message; logger.warn(`SWG Assist bench: scoring failed: ${err && err.message}`); }
    }

    // Works the checks and scores out over the past, from `since`, as if the bench had been running: each test is scored with the fit as of the
    // last 10:00 or 22:00 check before it. Earlier replay rows are replaced; live rows are never touched. Runs in slices.
    public replay(since: number): Promise<void> {
        if (this.replayState.running) return Promise.resolve();
        this.replayState = { running: true, since: since, done: 0 };
        return this.enqueue('replay', () => this.runReplay(since)).then(() => this.enqueueBoard());
    }
    private async runReplay(since: number): Promise<void> {
        try {
            const s = this.getSettings();
            const from = since - (this.maxFitDays() + 20) * DAY_MS, to = Date.now();
            await this.warmFor(from, to);
            const inp = await this.gatherInputsAsync(from, to);
            await yieldIfDue();
            const tests = inp.readings.map((r, k) => ({ r: r, k: k })).filter(x => x.k > 0 && x.r.t >= since);
            const variants = s.variants.filter(v => !v.retired && v.kind !== 'live');
            this.replayState.total = tests.length * variants.length;
            const fits: BenchFitRow[] = [], scores: BenchScoreRow[] = [];
            for (const v of variants) {
                const cache = new Map<number, BenchFitRow | undefined>();
                for (const x of tests) {
                    const check = lastCheckBefore(x.r.t);
                    // a model with the water balance: the fit with the balance as it was known at its check, the score with it as known at the test
                    // (as live scoring has it); every other input is cut at those times already
                    if (!cache.has(check)) { const f = await this.fitAt(v, v.dilution ? this.asKnownAt(inp, check) : inp, check, true); cache.set(check, f); if (f) fits.push(f); }
                    const fit = cache.get(check);
                    if (fit && fit.fit) scores.push(...(await this.scoreTest(v, v.dilution ? this.asKnownAt(inp, x.r.t) : inp, x.k, fit, true)));
                    this.replayState.done++;
                    await yieldIfDue();
                }
            }
            this.knownAt = [];
            this.rewriteRows(FITS_FILE, r => !r.replay);
            await yieldIfDue();
            this.rewriteRows(SCORES_FILE, r => !r.replay);
            await yieldIfDue();
            this.appendRows(FITS_FILE, fits);
            this.appendRows(SCORES_FILE, scores);
            await yieldIfDue();
            await this.chemReplay(since);
            logger.info(`SWG Assist bench: replay from ${new Date(since).toISOString()} wrote ${scores.length} scores for ${variants.length} variants.`);
        }
        catch (err) { this.replayState.error = err && err.message; logger.warn(`SWG Assist bench: replay failed: ${err && err.message}`); }
        finally { this.replayState.running = false; this.replayState.finishedAt = Date.now(); }
    }

    // ------------------------------------------------------------ the scoreboard

    public scores(days: number): BenchScoreRow[] {
        const from = Date.now() - days * DAY_MS;
        const fell = this.fallbackOf();
        return this.currentScores().filter(r => r.t >= from).sort((a, b) => a.t - b.t).map(r => fell(r) && !r.fallback ? Object.assign({}, r, { fallback: true }) : r);
    }
    // The score rows whose test is still in the FC history (see rowsWithTests): what the scoreboard, the score list and the advice read.
    private currentScores(): BenchScoreRow[] {
        return rowsWithTests(this.readRows<BenchScoreRow>(SCORES_FILE), archivedFcReadings().map(r => r.ts.getTime()).filter(t => isFinite(t)));
    }
    // The models whose newest live fit fell back to the 14-day plain average (too few intervals to fit).
    public fellBackNow(): Set<string> {
        const last = new Map<string, BenchFitRow>();
        for (const f of this.readRows<BenchFitRow>(FITS_FILE)) if (f && !f.replay && (!last.has(f.id) || f.t >= last.get(f.id)!.t)) last.set(f.id, f);
        return new Set(Array.from(last.values()).filter(f => f.fit && f.fit.fallback).map(f => f.id));
    }
    // Whether a score row was made on a model's 14-day plain fallback: kept on the row since 2026-12-08; for an older row, from its fit if still kept.
    private fallbackOf(): (r: BenchScoreRow) => boolean {
        const fellBack = new Set(this.readRows<BenchFitRow>(FITS_FILE).filter(f => f && f.fit && f.fit.fallback).map(f => `${f.id}|${f.v}|${f.t}|${!!f.replay}`));
        return r => !!r.fallback || (typeof r.fitAt === 'number' && fellBack.has(`${r.id}|${r.v}|${r.fitAt}|${!!r.replay}`));
    }
    public scoresCsv(days: number): string {
        const cols = ['t', 'id', 'v', 'horizon', 'mode', 'replay', 't1', 'f1', 'test', 'proj', 'miss', 'days', 'fitAt', 'sunShare', 'revisedProj', 'revisedMiss', 'revisedAt', 'gen', 'cov', 'flags', 'fallback'];
        const iso = (x: any) => typeof x === 'number' && x > 1e12 ? new Date(x).toISOString() : x;
        const cell = (x: any) => typeof x === 'undefined' ? '' : Array.isArray(x) ? x.join(' ') : String(x);
        return [cols.join(',')].concat(this.scores(days).map(r => cols.map(c => cell(iso((r as any)[c]))).join(','))).join('\n') + '\n';
    }

    // The scoreboard as the route serves it (design section 6): worked out by the queue after each job, not on the request, with what is running
    // now on top. Before the first one (just after a start) the request waits for it, unless a long job (a replay) is running: then it answers at
    // once with `pending: true` and no variants yet, so the page is neither kept waiting nor njsPC held. `fresh` works it out again first.
    private board: { at: number; value: any } | undefined;
    private enqueueBoard(): Promise<void> {
        return this.enqueue('board', async () => {
            const now = Date.now();
            await this.warmFor(now - 14 * DAY_MS, now);
            const g = this.scoreboardSteps();
            let r = g.next();
            while (!r.done) { await yieldIfDue(); r = g.next(); }
            this.board = { at: now, value: r.value };
            await yieldIfDue();
            try { this.params = this.parameters(now); }
            catch (err) { logger.warn(`SWG Assist bench: the model parameters failed: ${err && err.message}`); }
        });
    }
    // The model's parameters, read-only (AutoSwgBenchParams.ts): worked out with the scoreboard, or on the request before the first one.
    private params: any;
    public parametersCached(): any { if (!this.params) this.params = this.parameters(Date.now()); return this.params; }
    public parameters(now: number = Date.now()): any {
        const cfg: any = host().config.autoSwg();
        const gallons = cfg.gallons > 0 ? cfg.gallons : 0;
        const s = this.getSettings();
        const c = this.cyaInputs(gallons, now);
        const path0 = c.pathAt(now);
        const bal = path0.water;
        const id = typeof cfg.chlorinatorId === 'number' ? cfg.chlorinatorId : firstChlorinatorId();
        const chlor: any = typeof id === 'number' ? host().config.chlorinator(id) : undefined;
        const main = this.mainVariant();
        const fits = this.readRows<BenchFitRow>(FITS_FILE).filter(f => !f.replay && f.fit);
        const mainFit = main ? fits.filter(f => f.id === main.id && f.v === main.version).pop() : undefined;
        const chemRows = this.readRows<any>(CHEM_SCORES_FILE).filter(r => r.kind === 'fit' && !r.replay && r.fit);
        const phFits = PH_VARIANTS.map(v => { const f = chemRows.filter(r => r.id === v.id).pop(); return f ? f.fit : undefined; }).filter(f => !!f);
        let saltTests: { t: number; v: number }[] = [], strengths: number[] = [];
        try {
            const { ctx } = this.chemContext(now);
            saltTests = ctx.data.salt.map(p => ({ t: p.t, v: p.v }));
            strengths = acidChecks(ctx).map(x => x.bestStrength).filter(x => typeof x === 'number' && isFinite(x));
        }
        catch (err) { /* the water balance is optional here */ }
        return modelParameters({
            now: now, gallonsEntered: gallons, poolMathGallons: host().config.poolMathGallons(), outline: s.geometry.outline, deckToWaterIn: s.geometry.deckToWaterIn,
            rows: c.rows, saltAdds: archivedSaltAdditions().map(a => ({ t: a.ts.getTime(), pounds: a.pounds })),
            stabAdds: archivedStabilizerAdditions(gallons || undefined).map(a => ({ t: a.ts.getTime(), ppm: a.ppm, grams: a.grams })),
            cyaTests: c.cya, saltTests: saltTests, water: bal, rainK: path0.rainK, evapScale: s.water.evapScale,
            waterInUse: path0.waterSettings, waterFit: path0.waterFit,
            factor7: bal ? balanceFactor(bal, now - 7 * DAY_MS, now) : undefined, factor30: bal ? balanceFactor(bal, now - 30 * DAY_MS, now) : undefined,
            cellLbsPerDay: chlor ? chlor.cellLbsPerDay : (cfg.swgLbsPerDay || 0),
            mainFit: mainFit ? { id: mainFit.id, v: mainFit.v, t: mainFit.t, fit: mainFit.fit } : undefined, phFits: phFits, acidStrengths: strengths
        });
    }
    public async scoreboardCached(fresh: boolean = false): Promise<any> {
        if (fresh || (!this.board && !this.busy)) await this.enqueueBoard();
        const st = this.getSettings();
        const b = this.board ? this.board.value : { enabled: st.enabled, scoring: st.scoring, pending: true, variants: [] };
        return Object.assign({}, b, {
            lastCheck: this.lastCheck ? new Date(this.lastCheck).toISOString() : undefined, lastScored: this.lastScored ? new Date(this.lastScored).toISOString() : undefined,
            lastError: this.lastError, replay: this.replayState, redraw: this.redrawState, queue: this.queueStatus(), boardAt: this.board ? new Date(this.board.at).toISOString() : undefined
        });
    }
    // The settings or the water log changed: the scoreboard is worked out again.
    private boardStale() { this.board = undefined; void this.enqueueBoard(); }

    // For each variant version: live rows (last 90 days and all time) and replay rows apart, nowcast at the next test first, the paired difference
    // in absolute miss against the live projection on the same tests, the band the variant would itself show, the last ten misses, input coverage.
    public scoreboard(): any {
        const g = this.scoreboardSteps();
        let r = g.next();
        while (!r.done) r = g.next();
        return r.value;
    }
    private *scoreboardSteps(): Generator<void, any, void> {
        const s = this.getSettings();
        const all = this.currentScores();
        const now = Date.now();
        // flagged pairs (see scoreFlags) are judged with today's settings, the same way for live and every challenger; they stay in the rows but out of
        // the headline figures and the paired difference
        const sc = s.scoring;
        const fell = this.fallbackOf();
        const flagsOf = (r: BenchScoreRow) => scoreFlags(fell(r) && !r.fallback ? Object.assign({}, r, { fallback: true }) : r, sc);
        // the baseline's misses by test, for the live rows or the replay rows and a horizon (its nowcast: what it projected with the weather that happened)
        const base = s.variants.find(v => v.id === BASELINE_VARIANT && !v.retired);
        const baseBy = new Map<string, Map<number, number>>();
        const baseMisses = (replay: boolean, horizon: string) => {
            const k = `${replay}|${horizon}`;
            let m = baseBy.get(k);
            if (!m) {
                m = new Map<number, number>(base ? all.filter(r => r.id === base.id && r.v === base.version && !!r.replay === replay && r.horizon === horizon && r.mode === 'nowcast' && !flagsOf(r).length)
                    .map(r => [r.t, r.miss] as [number, number]) : []);
                baseBy.set(k, m);
            }
            return m;
        };
        // a block's figures, and its paired difference against the baseline on the same tests (same rows, same horizon)
        const block = (v: BenchVariant, rows: BenchScoreRow[], replay: boolean, horizon: string) => {
            const sum: any = scoreSummary(rows, { flagsOf: flagsOf, minGapN: sc.minGapN });
            if (!base) { sum.vsBase = { n: 0, note: 'not compared: model a is retired' }; return sum; }
            if (v.id === base.id) { sum.vsBase = { n: 0, note: 'this is the baseline' }; return sum; }
            const by = baseMisses(replay, horizon);
            const paired = rows.filter(r => by.has(r.t) && !flagsOf(r).length);
            sum.vsBase = pairedDifference(paired.map(r => r.miss), paired.map(r => by.get(r.t) as number));
            return sum;
        };
        yield;
        // the tests a model at a version was due to score: every FC test after the version's first live fit (for SWG Assist's own projection, its first
        // score) with a test before it at least 0.3 days earlier, as scoreTest needs
        const testTimes = archivedFcReadings().map(r => r.ts.getTime()).filter(t => isFinite(t)).sort((a, b) => a - b);
        const scoreable = testTimes.filter((t, k) => k > 0 && t - testTimes[k - 1] > 0.3 * DAY_MS);
        const firstAt = new Map<string, number>();
        const note = (k: string, t: number) => { const x = firstAt.get(k); if (typeof x !== 'number' || t < x) firstAt.set(k, t); };
        for (const f of this.readRows<BenchFitRow>(FITS_FILE)) if (!f.replay && f.fit) note(`${f.id}|${f.v}`, f.t);
        for (const r of all) if (!r.replay && r.mode === 'live') note(`${r.id}|${r.v}`, r.t1);
        // the trips in the FC history: each gap between two tests that is a trip under the scoring settings
        const tripGaps = testTimes.map((t, k) => ({ t1: testTimes[k - 1], t: t })).filter(g => typeof g.t1 === 'number' && isTripGap((g.t - g.t1) / DAY_MS, sc))
            .map(g => ({ t1: new Date(g.t1).toISOString(), t: new Date(g.t).toISOString(), days: round((g.t - g.t1) / DAY_MS, 1) }));
        yield;
        const variants: any[] = [];
        for (const v of s.variants) { variants.push(variantBlock(v)); yield; }
        function variantBlock(v: BenchVariant) {
            const mine = all.filter(r => r.id === v.id && r.v === v.version);
            const pick = (replay: boolean, horizon: string, mode: string, days?: number) =>
                mine.filter(r => !!r.replay === replay && r.horizon === horizon && r.mode === mode && (!days || r.t >= now - days * DAY_MS));
            const headMode = v.kind === 'live' ? 'live' : 'nowcast';
            const liveNext = pick(false, 'next', headMode);
            // the band the variant would show at its next test: the 90% half-width of its own misses before it, as the app shows its range
            const fair = liveNext.filter(r => !flagsOf(r).length);
            const ownBand = fair.length >= 5 ? scoreSummary(fair.slice(-30)).halfWidth90 : undefined;
            // the live figures over a period: the three views, the tests due and scored, and the earlier versions' figures over the same period
            const since = firstAt.get(`${v.id}|${v.version}`);
            const livePeriod = (days?: number) => {
                const from = typeof days === 'number' ? now - days * DAY_MS : -Infinity;
                const next = pick(false, 'next', headMode, days);
                const out: any = { next: block(v, next, false, 'next'), skip: block(v, pick(false, 'skip', headMode, days), false, 'skip'), forecast: block(v, pick(false, 'next', 'forecast', days), false, 'next') };
                out.tests = { due: typeof since === 'number' ? scoreable.filter(t => t > since && t >= from && t <= now).length : 0, scored: new Set(next.map(r => r.t)).size,
                    since: typeof since === 'number' ? new Date(since).toISOString() : undefined };
                const older = all.filter(r => r.id === v.id && r.v < v.version && !r.replay && r.horizon === 'next' && r.mode === headMode && r.t >= from);
                out.earlier = Array.from(new Set(older.map(r => r.v))).sort((a, b) => b - a).map(ver => {
                    const rs = older.filter(r => r.v === ver).sort((a, b) => a.t - b.t);
                    const sum = scoreSummary(rs, { flagsOf: flagsOf, minGapN: sc.minGapN });
                    return { version: ver, n: sum.n, mae: sum.mae, bias: sum.bias, halfWidth90: sum.halfWidth90, from: new Date(rs[0].t).toISOString(), to: new Date(rs[rs.length - 1].t).toISOString() };
                });
                return out;
            };
            const live: any = {};
            for (const [k, d] of BOARD_PERIODS) live[k] = livePeriod(d);
            return {
                id: v.id, version: v.version, label: v.label, tag: v.tag, short: shortNameOf(v, liveWindowDays()), kind: v.kind, retired: v.retired === true,
                live: live,
                // the trip view: each trip-length gap (see isTripGap) projected from the reading before it to the test after it, live and replay
                trips: { live: tripSummary(liveNext, sc, flagsOf), replay: tripSummary(pick(true, 'next', headMode), sc, flagsOf) },
                replay: { next: block(v, pick(true, 'next', headMode), true, 'next'), forecast: block(v, pick(true, 'next', 'forecast'), true, 'next'), skip: block(v, pick(true, 'skip', headMode), true, 'skip') },
                // the revised hindcast (tuning only): the live rows that have one, scored with the corrected CYA path
                revised: (() => {
                    const r = liveNext.filter(x => typeof x.revisedMiss === 'number');
                    if (!r.length) return undefined;
                    const o = { flagsOf: flagsOf, minGapN: sc.minGapN };
                    return Object.assign(scoreSummary(r.map(x => Object.assign({}, x, { miss: x.revisedMiss })), o), { asScored: scoreSummary(r, o) });
                })(),
                ownBand: ownBand,
                lastMisses: liveNext.slice(-10).map(r => { const f = flagsOf(r); return { t: new Date(r.t).toISOString(), test: r.test, proj: r.proj, miss: r.miss, days: r.days, flags: f.length ? f : undefined }; })
            };
        }
        // the comparisons between models (AutoSwgBenchCompare.ts): the current models on the same tests, and each one-setting change, at the next
        // test with the weather that happened (live rows) and over the replay rows
        const mainId = (this.mainVariant() || {} as BenchVariant).id;
        // the live comparisons for each period (the replay ones over the replay's own span)
        const comparisons: any = { live: {} };
        const compareOver = (replay: boolean, from: number) => {
            const series: CompareSeries[] = s.variants.filter(v => !v.retired && !(replay && v.kind === 'live')).map(v => {
                const mode = v.kind === 'live' ? 'live' : 'nowcast';
                return { def: v, rows: all.filter(r => r.id === v.id && r.v === v.version && !!r.replay === replay && r.horizon === 'next' && r.mode === mode && r.t >= from && !flagsOf(r).length) };
            });
            return { sameTests: sameTests(series, mainId), oneChange: oneChange(series, mainId) };
        };
        for (const [k, d] of BOARD_PERIODS) { comparisons.live[k] = compareOver(false, typeof d === 'number' ? now - d * DAY_MS : -Infinity); yield; }
        comparisons.replay = compareOver(true, -Infinity);
        yield;
        comparisons.verdict = { p: VERDICT_P, minN: VERDICT_MIN_N, minShare: SAME_TESTS_MIN_SHARE };
        let coverage: any, stabilizer: any, cya: any, chem: any;
        try {
            const gi = this.gatherSteps(now - 14 * DAY_MS, now);
            let gr = gi.next();
            while (!gr.done) { yield; gr = gi.next(); }
            const inp = gr.value;
            coverage = Object.assign(inputCoverage(inp.rows, now - 14 * DAY_MS, now), { weatherSource: !!weatherSource(), waterTempSource: !!waterTempSource(), pumpSource: !!pumpSource(), solarTempSource: !!solarTempSource(), place: typeof inp.sources.lat === 'number' });
            stabilizer = archivedStabilizerAdditions(inp.gallons).slice(-10).map(a => ({ ts: a.ts.toISOString(), grams: Math.round(a.grams), ppm: Math.round(a.ppm * 10) / 10 }));
        }
        catch (err) { coverage = { error: err && err.message }; }
        yield;
        try { cya = this.cyaReport(120, false); }
        catch (err) { cya = { error: err && err.message }; }
        yield;
        try { const c = this.chemReport(120, false); chem = { advice: c.advice, now: c.now, pairs: c.pairs, variants: c.variants }; }
        catch (err) { chem = { error: err && err.message }; }
        return {
            enabled: s.enabled, scoring: sc, lastCheck: this.lastCheck ? new Date(this.lastCheck).toISOString() : undefined, lastScored: this.lastScored ? new Date(this.lastScored).toISOString() : undefined,
            lastError: this.lastError, replay: this.replayState, redraw: this.redrawState, trips: tripGaps, coverage: coverage, stabilizerAdditions: stabilizer, cya: cya, chem: chem, variants: variants,
            main: mainId, baseline: base ? { id: base.id, tag: base.tag, version: base.version } : undefined, comparisons: comparisons
        };
    }

    // The CYA path over the last `days` days as known now (every 6 hours, with `samples`), the tests and how the path took each, the additions, the
    // rain k, the advice, the recorded tests and the last drift checks.
    // The water balance as known now: the level (inches against your mark from the first level reading on, before that against the start of the
    // rows; held at the deck), the evaporation and rain by day, the
    // concentration factor, the local water log, and the level ahead from the newest saved weather forecast (with the hours it would spill).
    public waterReport(days: number = 30, now: number = Date.now()): any {
        const d = Math.max(3, Math.min(400, Math.floor(days) || 30));
        const cfg: any = host().config.autoSwg();
        const gallons = cfg.gallons > 0 ? cfg.gallons : 0;
        const w = this.waterOptions(gallons);
        const inp = this.cyaInputs(gallons, now);
        const pathNow = inp.pathAt(now);
        const bal: WaterBalance | undefined = pathNow.water;
        const ws: WaterSettings = pathNow.waterSettings || this.getSettings().water;
        const iso = (t: number) => new Date(t).toISOString();
        const wf = pathNow.waterFit;
        // what the level readings say: the settings in force, what was fitted from how many stretches, and each stretch between two readings
        const fit = {
            evapScale: round(ws.evapScale, 2), rainFactor: round(typeof ws.rainFactor === 'number' ? ws.rainFactor : 1, 2), fitFromLevels: this.getSettings().water.fitFromLevels !== false,
            fittedEvapScale: wf && typeof wf.evapScale === 'number' ? round(wf.evapScale, 2) : undefined, dryStretches: wf ? wf.dry : 0,
            fittedRainFactor: wf && typeof wf.rainFactor === 'number' ? round(wf.rainFactor, 2) : undefined, wetStretches: wf ? wf.wet : 0,
            pairs: wf ? wf.pairs.map(x => ({ t1: iso(x.t1), t2: iso(x.t2), change: round(x.change), net: round(x.net), rain: round(x.rain), evap: round(x.evap), kind: x.kind })) : [],
            sensorDropped: inp.water && inp.water.sensorDropped ? inp.water.sensorDropped.length : 0
        };
        // the level sensor's daily levels: kept apart from `log` (they are not in the water log and cannot be deleted from it)
        const wsx = inp.water;
        const sensorLevels = wsx && wsx.sensorEvents && wsx.sensorEvents.length ? {
            used: (wsx.events as WaterEvent[]).filter(e => e.source === 'sensor').map(e => ({ t: iso(e.t), level: e.level, n: e.n, spreadIn: e.spreadIn, sig: e.sig, noFit: e.noFit || undefined })),
            dropped: (wsx.sensorDropped || []).map((x: any) => ({ t: iso(x.t), level: x.level, predicted: x.predicted }))
        } : undefined;
        const base: any = { settings: this.getSettings().water, inUse: fit, sensorLevels: sensorLevels, depth: w ? round(w.depth, 1) : undefined, spillInches: w ? w.spillInches : undefined, log: waterEvents().map(e => Object.assign({}, e, { t: iso(e.t) })), forecast: (() => { const f = forecastSource(); return f ? f.status() : { snapshots: 0, error: 'the forecast is not available' }; })() };
        if (!bal || !bal.t.length) return Object.assign(base, { note: 'No water balance: the pool needs gallons (SWG Assist settings) and an outline (bench geometry).' });
        const n = bal.t.length, from = now - d * DAY_MS;
        const byDay = new Map<string, { rain: number; rainIn: number; evap: number; spilled: number }>();
        const samples: [string, number][] = [];
        for (let i = 0; i < n; i++) {
            const t = bal.t[i];
            if (t <= from) continue;
            const day = localDate(t - 1);
            const x = byDay.get(day) || { rain: 0, rainIn: 0, evap: 0, spilled: 0 };
            const r = inp.rows[i];
            x.rain += r && typeof r.rain === 'number' ? r.rain : 0; x.rainIn += bal.rain[i]; x.evap += bal.evap[i]; x.spilled += bal.spilled[i];
            byDay.set(day, x);
            if (t % (6 * HOUR_MS) === 0) samples.push([iso(t), round(bal.level[i])]);
        }
        const levelNow = bal.level[n - 1];
        // ahead: the newest saved forecast from the last row on
        const fs_ = forecastSource(), snap = fs_ ? fs_.at(now) || fs_.latest() : undefined;
        const ahead: { t: string; level: number; rain: number; evap: number }[] = [];
        let spillAt: string | undefined, maxLevel = levelNow;
        // the top of the skimmer opening against the mark (water settings): only once the level is against the mark (a level reading)
        const skimTop = typeof bal.anchoredAt === 'number' && typeof ws.skimmerTopIn === 'number' ? ws.skimmerTopIn : undefined;
        let skimAt: string | undefined;
        if (snap && w) {
            const fc = forecastFor(snap, undefined, w.depth, waterTempBefore(inp.rows, now), ws.evapScale, ws.rainFactor);
            const rf = typeof ws.rainFactor === 'number' ? ws.rainFactor : 1;
            let level = levelNow, rain = 0, evap = 0;
            for (const [t, , r] of snap.hours) {
                if (t <= bal.t[n - 1]) continue;
                const h = fc && fc.hours ? fc.hours.get(t) : undefined;
                const rr = typeof r === 'number' ? Math.max(0, r) * rf : 0;
                // the hour's evaporation back out of its factor: depth / (depth + rain - evap) = f
                const e = h && typeof h.dil === 'number' && h.dil > 0 ? Math.max(0, w.depth + rr - w.depth / h.dil) : 0;
                level += rr - e; rain += rr; evap += e;
                if (typeof w.spillInches === 'number' && level > w.spillInches) { if (!spillAt) spillAt = iso(t); level = w.spillInches; }
                if (typeof skimTop === 'number' && level > skimTop && !skimAt) skimAt = iso(t);
                maxLevel = Math.max(maxLevel, level);
                if (t % (6 * HOUR_MS) === 0) ahead.push({ t: iso(t), level: round(level), rain: round(rain), evap: round(evap) });
            }
        }
        return Object.assign(base, {
            levelNow: round(levelNow),
            levelFrom: typeof bal.anchoredAt === 'number' ? 'mark' : 'rows', levelAnchoredAt: typeof bal.anchoredAt === 'number' ? iso(bal.anchoredAt) : undefined,
            levelAnchoredBy: typeof bal.anchoredAt === 'number' ? bal.anchoredBy : undefined,
            levelNote: typeof bal.anchoredAt === 'number'
                ? 'inches against your level mark, from the level reading of ' + iso(bal.anchoredAt) + ' on (reset at each reading); the mark counts as the normal level the deck distance is measured from; logged water removed lowers it, unlogged removal leaves it high'
                : 'inches against the level at the start of the rows (log a level reading to measure against your mark); logged water removed lowers it, unlogged removal leaves it high',
            factor: { days7: round(balanceFactor(bal, now - 7 * DAY_MS, now), 4), days30: round(balanceFactor(bal, now - 30 * DAY_MS, now), 4) },
            days: Array.from(byDay.entries()).map(([day, x]) => ({ date: day, rain: round(x.rain), rainIn: round(x.rainIn), evap: round(x.evap), spilled: round(x.spilled) })),
            level: samples, ahead: ahead, aheadMax: round(maxLevel), spillAhead: spillAt, forecastAt: snap ? iso(snap.t) : undefined,
            // the skimmer: the water above the top of its opening now, or from when in the forecast (it stops skimming; take some water out)
            skimmerTopIn: typeof skimTop === 'number' ? skimTop : undefined,
            overSkimmer: typeof skimTop === 'number' ? levelNow > skimTop : undefined,
            skimmerAhead: typeof skimTop === 'number' && !(levelNow > skimTop) ? skimAt : undefined
        });
    }
    // The water log changed: the hourly rows stay (they do not read the log), the water report and the scoreboard are worked out again.
    public addWater(body: any): any { const e = waterLog.add(body); this.waterVersion++; if (this.board) this.boardStale(); return e; }
    public removeWater(id: string): boolean { const ok = waterLog.remove(id); if (ok) { this.waterVersion++; if (this.board) this.boardStale(); } return ok; }

    // The water report for the route, worked out by the queue and kept for the hour (2026-12-06: worked out on the request it held njsPC 1.3 to
    // 1.5 s on the Pi). In a new hour the last report answers at once (stale: true) while the queue works out the new one; after a change to the
    // water log or the settings the request waits for the new one. The hourly rows are the ones the checks and the scoreboard already built.
    private waterVersion = 0;
    private waterCache = new Map<number, { hour: number; version: number; at: number; value: any }>();
    private enqueueWater(days: number): Promise<void> {
        return this.enqueue(`water ${days}`, async () => {
            const now = Date.now(), version = this.waterVersion;
            await this.longRowsAsync(now);
            await yieldIfDue();
            const value = this.waterReport(days, now);
            if (this.waterCache.size > 8) this.waterCache.clear();
            this.waterCache.set(days, { hour: Math.floor(now / HOUR_MS), version: version, at: now, value: value });
        });
    }
    // What each hourly input had over the last `days`, day by day (dailyCoverage): read, filled or missing, and whether solar ran. A report only.
    public async coverageReport(days: number = 30): Promise<any> {
        days = Math.max(1, Math.min(400, Math.round(days) || 30));
        const now = host().now();
        const inp = await this.gatherInputsAsync(now - days * DAY_MS, now);
        return { days: days, sources: sourcesAvailable(), total: inputCoverage(inp.rows, now - days * DAY_MS, now), byDay: dailyCoverage(inp.rows, now - days * DAY_MS, now) };
    }
    public async waterReportCached(days: number = 30): Promise<any> {
        const d = Math.max(3, Math.min(400, Math.floor(days) || 30));
        const hour = Math.floor(Date.now() / HOUR_MS);
        const c = this.waterCache.get(d);
        if (c && c.version === this.waterVersion && c.hour === hour) return c.value;
        if (c && c.version === this.waterVersion) { void this.enqueueWater(d); return Object.assign({}, c.value, { stale: true, reportAt: new Date(c.at).toISOString() }); }
        await this.enqueueWater(d);
        const n = this.waterCache.get(d);
        return n ? n.value : this.waterReport(d);
    }

    public cyaReport(days: number, samples: boolean = true): any {
        const now = Date.now();
        const d = Math.max(7, Math.min(400, Math.floor(days) || 120));
        const cfg: any = host().config.autoSwg();
        const inp = this.cyaInputs(cfg.gallons > 0 ? cfg.gallons : 0, now);
        const p = inp.pathAt(now);
        const from = now - d * DAY_MS;
        const iso = (t: number) => new Date(t).toISOString();
        const recorded = this.readRows<any>(CYA_FILE);
        const nowVal = round(p.at(now), 1);
        const storm = (e: any) => Object.assign({}, e, { t1: iso(e.t1), t2: iso(e.t2), m: round(e.m, 2), inches: round(e.inches, 2) });
        return {
            settings: this.getSettings().cya, source: p.source, rainK: round(p.rainK, 4), defaultK: round(p.defaultK, 4), lossPerMonth: p.lossNow,
            now: nowVal, anchor: p.anchor ? { t: iso(p.anchor.t), ppm: p.anchor.ppm } : undefined,
            // TFP's SWG FC levels at the CYA on the path now (the minimum, the target range and SLAM)
            tfpFc: tfpSwgFc(nowVal),
            // how the TFP path did at the tests (a check; it never changes the path)
            vsTests: pathVsTests(p, from),
            runoff: p.runoff.map(storm),
            storms: p.storms.filter(e => e.t2 >= from).map(storm),
            tests: p.notes.filter(n => n.t >= from).map(n => Object.assign({}, n, { t: iso(n.t) })),
            additions: inp.cyaAdds.filter(a => a.t >= from).map(a => ({ t: iso(a.t), ppm: round(a.ppm, 1) })),
            advice: this.lastAdvice || host().publish.currentAdvice('cya'),
            records: recorded.filter(r => r.kind === 'test').slice(-10).map(r => Object.assign({}, r, { t: iso(r.t) })),
            drift: recorded.filter(r => r.kind === 'drift').slice(-4).map(r => Object.assign({}, r, { t: iso(r.t) })),
            path: samples ? pathSamples(p, from, now).map(x => [iso(x[0]), x[1]]) : undefined
        };
    }

    // ------------------------------------------------------------ the water balance (AutoSwgBenchChem.ts)

    // The chemistry as of now: PoolMath's tests and doses, the long rows, the CYA path and the rain dilution the path uses.
    public chemContext(now: number = Date.now()): { ctx: ChemContext; clocks: PhClockIndex } {
        const cfg: any = host().config.autoSwg();
        const pm: any = { gallons: host().config.poolMathGallons() };
        const gallons = cfg.gallons > 0 ? cfg.gallons : (pm && pm.gallons > 0 ? pm.gallons : 0);
        const c = this.cyaInputs(gallons, now);
        const s = this.getSettings();
        const path = c.pathAt(now);
        const dil = new Dilution(c.rows, c.saltAdds);
        if (s.cya.source === 'rain' || s.cya.source === 'both') dil.setRunoff(path.rainK, now, s.cya.runoffMax);
        let entries: any[] = [];
        try { entries = readPoolMathArchive().entries || []; }
        catch (err) { logger.warn(`SWG Assist bench: could not read the PoolMath archive: ${err && err.message}`); }
        const id = typeof cfg.chlorinatorId === 'number' ? cfg.chlorinatorId : firstChlorinatorId();
        const chlor: any = typeof id === 'number' ? host().config.chlorinator(id) : undefined;
        const lbs = chlor ? chlor.cellLbsPerDay : (cfg.swgLbsPerDay || 0);
        const ppmPerHourAtFull = poundsToPpm(lbs / 24, gallons);
        const ctx: ChemContext = {
            data: chemFromEntries(entries), gallons: gallons, cya: path.at,
            dilution: (t1: number, t2: number) => dil.factor(t1, t2, s.cya.source, path.rainK), rows: c.rows, ppmPerHourAtFull: ppmPerHourAtFull
        };
        return { ctx: ctx, clocks: new PhClockIndex(c.rows, ppmPerHourAtFull) };
    }

    // At a check: every pH variant is fitted on what is known now (frozen for the tests to come), and the advice and the run are published. Never throws.
    private async chemCheck(now: number) {
        try {
            const s = this.getSettings().chem;
            const { ctx, clocks } = this.chemContext(now);
            await yieldIfDue();
            const pairs = phPairs(ctx, now, s);
            await yieldIfDue();
            const fits: PhFit[] = [];
            for (const v of PH_VARIANTS) { fits.push(fitPh(v, pairs, clocks, s)); await yieldIfDue(); }
            this.appendRows(CHEM_SCORES_FILE, fits.map(f => ({ t: now, kind: 'fit', id: f.id, fit: f })));
            await this.chemPublish(ctx, clocks, fits, now);
        }
        catch (err) { logger.warn(`SWG Assist bench: the water balance check failed: ${err && err.message}`); }
    }

    // After new readings: each pH test of the last SCORE_DAYS days not scored yet, by every variant with the fit it froze at the last check before the
    // test; then the advice and the run again with the newest fits. Never throws.
    private async chemScore(now: number) {
        try {
            const { ctx, clocks } = this.chemContext(now);
            await yieldIfDue();
            const rows = this.readRows<any>(CHEM_SCORES_FILE);
            const have = new Set(rows.filter(r => r.kind === 'score' && !r.replay).map(r => `${r.id}|${r.what}|${r.t}`));
            const fits = rows.filter(r => r.kind === 'fit' && !r.replay && r.fit).sort((a, b) => a.t - b.t);
            const since = now - SCORE_DAYS * DAY_MS;
            const ph = ctx.data.ph;
            const fresh: ChemScoreRow[] = [];
            for (let k = 1; k < ph.length; k++) {
                const b = ph[k];
                if (b.t < since || b.t > now) continue;
                for (const v of PH_VARIANTS) {
                    if (have.has(`${v.id}|ph|${b.t}`)) continue;
                    let fit: any;
                    for (const f of fits) { if (f.id !== v.id) continue; if (f.t < b.t) fit = f; else break; }
                    if (!fit) continue;
                    fresh.push(...scorePhTest(ctx, v, fit.fit, clocks, k, fit.t, false, this.getSettings().scoring.maxGapDays));
                    await yieldIfDue();
                }
            }
            this.appendRows(CHEM_SCORES_FILE, fresh);
            if (fresh.length) logger.info(`SWG Assist bench: ${fresh.length} pH/CSI score${fresh.length === 1 ? '' : 's'} added.`);
            const latest: PhFit[] = [];
            for (const v of PH_VARIANTS) { const f = fits.filter(x => x.id === v.id).pop(); if (f) latest.push(f.fit); }
            if (latest.length) await this.chemPublish(ctx, clocks, latest, now);
        }
        catch (err) { logger.warn(`SWG Assist bench: scoring the pH tests failed: ${err && err.message}`); }
    }

    // The acid advice on state.autoSwg.benchAcidAdvice (when it changed), and the run: the main variant's pH from the last pH test to CHEM_AHEAD_DAYS
    // ahead every 6 hours, with the CSI, TA and CYA there, appended to CHEM_RUNS_FILE for the History panel.
    private lastAcidAdvice: AcidAdvice | undefined;
    private chemTrimmedAt = 0;
    private async chemPublish(ctx: ChemContext, clocks: PhClockIndex, fits: PhFit[], now: number) {
        const s = this.getSettings().chem;
        const v = PH_VARIANTS.find(x => x.id === s.main) || PH_VARIANTS[0];
        const fit = fits.find(f => f.id === v.id);
        if (!fit) return;
        const advice = acidAdvice(ctx, v, fit, clocks, now, s, shortDate);
        await yieldIfDue();
        this.lastAcidAdvice = advice;
        host().publish.advice('acid', advice);
        const last = ctx.data.ph.filter(p => p.t <= now).pop();
        if (!last) return;
        const times: number[] = [];
        for (let t = Math.ceil(last.t / CHEM_STEP_MS) * CHEM_STEP_MS; t <= now + CHEM_AHEAD_DAYS * DAY_MS; t += CHEM_STEP_MS) times.push(t);
        const ph = projectPh(ctx, v, fit, clocks, last.t, last.v, times, now);
        await yieldIfDue();
        const r1 = (x: number) => typeof x === 'number' && isFinite(x) ? Math.round(x * 10) / 10 : undefined;
        const r2 = (x: number) => typeof x === 'number' && isFinite(x) ? Math.round(x * 100) / 100 : undefined;
        const run: any = {
            t: now, kind: 'run', run: now, variant: v.id, fit: { r: fit.r, c: fit.c, n: fit.n }, start: { t: last.t, ph: last.v },
            points: times.map((t, k) => [t, r2(ph[k]), r2(csiAt(ctx, t, ph[k])), r1(taAt(ctx, t)), r1(ctx.cya(t))])
        };
        if (advice.level !== 'none') run.advice = { level: advice.level, at: advice.at, doseFlOz: advice.doseFlOz, doseNowFlOz: advice.doseNowFlOz, doseTo: advice.doseTo, reason: advice.reason, text: advice.text };
        this.appendRows(CHEM_RUNS_FILE, [run]);
        if (Date.now() - this.chemTrimmedAt > 7 * DAY_MS) { this.chemTrimmedAt = Date.now(); await this.rewriteRowsAsync(CHEM_RUNS_FILE, () => true); await this.rewriteRowsAsync(CHEM_SCORES_FILE, () => true); }
    }

    // The pH tests since `since` worked out as if the bench had been running: each scored with the fits as of the last 10:00 or 22:00 check before it.
    // Earlier replay rows are replaced; live rows are kept.
    private async chemReplay(since: number) {
        const s = this.getSettings();
        const { ctx, clocks } = this.chemContext(Date.now());
        const ph = ctx.data.ph;
        const cache = new Map<number, PhFit[]>();
        const fitRows: any[] = [], scores: ChemScoreRow[] = [];
        for (let k = 1; k < ph.length; k++) {
            if (ph[k].t < since) continue;
            const check = lastCheckBefore(ph[k].t);
            if (!cache.has(check)) {
                const pairs = phPairs(ctx, check, s.chem);
                const fits = PH_VARIANTS.map(v => fitPh(v, pairs, clocks, s.chem));
                cache.set(check, fits);
                fitRows.push(...fits.map(f => ({ t: check, kind: 'fit', id: f.id, fit: f, replay: true })));
            }
            await yieldIfDue();
            const fits = cache.get(check);
            for (const v of PH_VARIANTS) {
                const f = fits.find(x => x.id === v.id);
                if (f) scores.push(...scorePhTest(ctx, v, f, clocks, k, check, true, s.scoring.maxGapDays));
            }
        }
        this.rewriteRows(CHEM_SCORES_FILE, r => !r.replay);
        this.appendRows(CHEM_SCORES_FILE, fitRows);
        this.appendRows(CHEM_SCORES_FILE, scores);
        logger.info(`SWG Assist bench: the pH replay wrote ${scores.length} scores.`);
    }

    // The water balance as known now: the paths and the projection, each variant's fit and scores (live and replay apart, pH and CSI), the acid advice,
    // each dose against the chemistry (with the strength that explains it), the borate tests against the dilution, and our CSI against PoolMath's.
    public chemReport(days: number, detail: boolean = true): any {
        const now = Date.now();
        const d = Math.max(7, Math.min(400, Math.floor(days) || 120));
        const from = now - d * DAY_MS;
        const s = this.getSettings();
        const { ctx, clocks } = this.chemContext(now);
        const iso = (t: number) => new Date(t).toISOString();
        const r2 = (x: number) => typeof x === 'number' && isFinite(x) ? Math.round(x * 100) / 100 : undefined;
        const pairs = phPairs(ctx, now, s.chem);
        const fits = PH_VARIANTS.map(v => fitPh(v, pairs, clocks, s.chem));
        const all = this.readRows<any>(CHEM_SCORES_FILE).filter(r => r.kind === 'score') as ChemScoreRow[];
        const variants = PH_VARIANTS.map(v => {
            const mine = all.filter(r => r.id === v.id && r.t >= from);
            const pick = (replay: boolean, what: string) => mine.filter(r => !!r.replay === replay && r.what === what);
            return {
                id: v.id, label: v.label, kind: v.kind, main: v.id === s.chem.main, fit: fits.find(f => f.id === v.id),
                live: { ph: chemSummary(pick(false, 'ph')), csi: chemSummary(pick(false, 'csi')) },
                replay: { ph: chemSummary(pick(true, 'ph')), csi: chemSummary(pick(true, 'csi')) },
                lastMisses: detail ? pick(false, 'ph').slice(-10).map(r => ({ t: iso(r.t), start: r.start, test: r.test, proj: r.proj, miss: r.miss, days: r.days, flags: r.flags })) : undefined
            };
        });
        const main = PH_VARIANTS.find(x => x.id === s.chem.main) || PH_VARIANTS[0];
        const mainFit = fits.find(f => f.id === main.id);
        const last = ctx.data.ph.filter(p => p.t <= now).pop();
        const phNow = last ? projectPh(ctx, main, mainFit, clocks, last.t, last.v, [now], now)[0] : undefined;
        const ta = taAt(ctx, now);
        const out: any = {
            settings: s.chem,
            now: {
                ph: r2(phNow), csi: typeof phNow === 'number' ? r2(csiAt(ctx, now, phNow)) : undefined, ta: r2(ta), ch: r2(chAt(ctx, now)), cya: r2(ctx.cya(now)),
                borates: r2(borAt(ctx, now)), salt: saltAt(ctx, now), tempF: r2(tempAt(ctx, now)),
                settles: r2(settleAt(ctx, now) + (mainFit && mainFit.c || 0)), lastTest: last ? { t: iso(last.t), ph: last.v } : undefined
            },
            advice: this.lastAcidAdvice || host().publish.currentAdvice('acid'),
            pairs: { n: pairs.length, recent: pairs.filter(p => p.w > 1).length, since: ctx.data.acid.length ? iso(ctx.data.acid[0].t) : undefined },
            variants: variants
        };
        if (!detail) return out;
        out.acid = acidChecks(ctx, from).map(x => Object.assign({}, x, { t: iso(x.t) }));
        out.borates = borateChecks(ctx).filter(x => x.t2 >= from).map(x => Object.assign({}, x, { t1: iso(x.t1), t2: iso(x.t2) }));
        // our CSI from the test's own values against PoolMath's, at each test with both
        const diffs: number[] = [];
        for (const c of ctx.data.csi) {
            if (c.t < from) continue;
            const p = ctx.data.ph.find(x => x.t === c.t), taT = ctx.data.ta.find(x => x.t === c.t), ch = ctx.data.ch.find(x => x.t === c.t);
            if (!p || !taT || !ch) continue;
            const ours = csi(p.v, taT.v, ch.v, ctx.cya(c.t), saltAt(ctx, c.t), borAt(ctx, c.t), tempAt(ctx, c.t));
            if (typeof ours === 'number') diffs.push(ours - c.v);
        }
        out.csiVsPoolMath = diffs.length ? { n: diffs.length, meanDiff: r2(diffs.reduce((a, b) => a + b, 0) / diffs.length), meanAbsDiff: r2(diffs.reduce((a, b) => a + Math.abs(b), 0) / diffs.length) } : { n: 0 };
        const run = this.readRows<any>(CHEM_RUNS_FILE).filter(r => r.kind === 'run').pop();
        out.projection = run ? { run: iso(run.run), variant: run.variant, points: run.points.map((p: any[]) => [iso(p[0]), p[1], p[2], p[3], p[4]]) } : undefined;
        return out;
    }

    // The runs between from and to (for the History panel): each run's points, oldest run first.
    public chemRuns(from: number, to: number): any[] {
        return this.readRows<any>(CHEM_RUNS_FILE).filter(r => r.kind === 'run' && r.run >= from - CHEM_AHEAD_DAYS * DAY_MS && r.run <= to).sort((a, b) => a.run - b.run);
    }

    // ------------------------------------------------------------ the closed-loop simulator

    // Runs the simulator in the background: the live projection, the plain averages and each model variant feed the real range control, for `seeds`
    // seeds at a test rhythm, on the 'k' plant and (when there is sun) the model plant. One seed at a time, with a pause between.
    public simulate(req: { rhythm?: SimRhythm; seeds?: number; days?: number; runWindow?: 'sun' | 'sunOffset' }): Promise<void> {
        if (this.simState.running) return Promise.resolve();
        this.simState = { running: true, request: req, done: 0, startedAt: Date.now() };
        return this.enqueue('sim', () => this.runSimulate(req));
    }
    private async runSimulate(req: { rhythm?: SimRhythm; seeds?: number; days?: number; runWindow?: 'sun' | 'sunOffset' }): Promise<void> {
        const rhythm: SimRhythm = req.rhythm === 'weekly' || req.rhythm === 'real' ? req.rhythm : 'twiceWeekly';
        const seeds = Math.max(1, Math.min(50, Math.floor(Number(req.seeds) || 20)));
        const days = Math.max(30, Math.min(400, Math.floor(Number(req.days) || 300)));
        this.simState = { running: true, request: { rhythm: rhythm, seeds: seeds, days: days, runWindow: req.runWindow || 'sun' }, done: 0, startedAt: Date.now() };
        try {
            const end = Math.floor(Date.now() / HOUR_MS) * HOUR_MS, start = end - days * DAY_MS;
            await this.warmFor(start - 60 * DAY_MS, end);
            const inp = await this.gatherInputsAsync(start - 60 * DAY_MS, end);
            const cfg: any = host().config.autoSwg();
            const loc: any = host().config.location();
            const swg = inp.sources.swgEntries.map(e => ({ t: e.ts, ppmPerDay: e.ppmPerDay, hrs: e.hrs, pct: e.pct }));
            const data: SimData = {
                start: start, end: end, lat: loc && typeof loc.latitude === 'number' ? loc.latitude : 28.5, lon: loc && typeof loc.longitude === 'number' ? loc.longitude : -81.5,
                fc: archivedFcReadings().map(r => ({ t: r.ts.getTime(), fc: r.value })), swg: swg,
                adds: inp.sources.chlorine.map(c => ({ t: c.ts, ppm: c.ppm })), rows: inp.rows, cya: inp.cya,
                ppmPerHourAtFull: poundsToPpm(inp.sources.cellLbsPerDay / 24, inp.gallons)
            };
            const settings = simSettingsFrom(cfg, req.runWindow);
            // TFP's minimum FC for an SWG pool at the CYA on the path now: the outcome counts the hours below it (belowTfpMin)
            if (inp.cya.length) settings.tfpMin = tfpSwgFc(inp.cyaPathAt(end).at(end)).min;
            const cal = buildCalendar(data, settings);
            const s = this.getSettings();
            const projectors: Projector[] = [liveProjector()];
            for (const v of s.variants) {
                if (v.retired) continue;
                if (v.kind === 'plain') projectors.push(plainProjector(v.windowDays || 14, v.steadyFc));
                else if (v.kind === 'model' && inp.rows.some(r => typeof r.sun === 'number')) projectors.push(modelProjector(v));
            }
            const mainModel = s.variants.find(v => v.id === 'sun-cya-30' && !v.retired) || s.variants.find(v => v.kind === 'model' && !v.retired);
            const plants: { name: string; plant: any }[] = [{ name: 'k', plant: 'k' }];
            const mp = mainModel ? fitModelPlant(data, mainModel) : undefined;
            if (mp) plants.push({ name: 'model', plant: mp });
            this.simState.total = plants.length * projectors.length * seeds;
            const results: any = {};
            for (const p of plants) {
                results[p.name] = {};
                for (const pr of projectors) {
                    const list: SimOutcome[] = [];
                    for (let k = 0; k < seeds; k++) {
                        const sd = 1000 + k;
                        list.push(outcome(simulate(data, cal, settings, pr, testsFor(rhythm, sd, data), sd, p.plant), settings));
                        this.simState.done++;
                        await yieldIfDue();
                    }
                    results[p.name][pr.name] = summarizeOutcomes(list);
                }
            }
            this.simState.results = results;
        }
        catch (err) { this.simState.error = err && err.message; logger.warn(`SWG Assist bench: simulation failed: ${err && err.message}`); }
        finally { this.simState.running = false; this.simState.finishedAt = Date.now(); }
    }
    public simStatus(): any { return this.simState; }

    // ------------------------------------------------------------ the plugin's life (index.ts)

    // Whether the scheduled work may run (index.ts sets the gate from the capability registry: evaluator.bench available). The reason it may not is
    // kept for the status.
    public gate: (() => true | string) | undefined;
    private gateReason: string | undefined;
    private gateOpen(): boolean {
        let g: true | string = true;
        try { g = this.gate ? this.gate() : true; } catch (err) { g = `the gate failed: ${err && err.message}`; }
        this.gateReason = g === true ? undefined : g;
        return g === true;
    }

    // What is running, for the plugin's status.
    public runStatus(): any {
        return {
            waiting: this.gateReason,
            busy: this.busy, queue: this.queueStatus(), lastCheck: this.lastCheck ? new Date(this.lastCheck).toISOString() : undefined,
            lastScored: this.lastScored ? new Date(this.lastScored).toISOString() : undefined, lastError: this.lastError,
            replayRunning: this.replayState.running, simRunning: this.simState.running
        };
    }
    // Ends the running work at its next pause and resolves once nothing runs. Waits on plain timers: the host's are being cleared.
    public async stop(maxMs: number = 25000): Promise<void> {
        abortWork(true);
        const until = Date.now() + maxMs;
        while ((this.busy || this.draining) && Date.now() < until) await new Promise<void>(r => setTimeout(r, 50));
        if (this.busy || this.draining) throw new Error('the bench did not stop in time');
    }
}

// The local 10:00 or 22:00 at or before t (the automatic checks' times).
export function lastCheckBefore(t: number): number {
    const d = new Date(t);
    for (let k = 0; k < 3; k++) {
        const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - k);
        for (const h of [22, 10]) { const c = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h).getTime(); if (c < t) return c; }
    }
    return t - DAY_MS;
}

// SWG Assist's burn window (its windowDays setting), for the short name of its projection (model a).
function liveWindowDays(): number { try { return simSettingsFrom(host().config.autoSwg()).windowDays; } catch (err) { return DEFAULT_SIM_SETTINGS.windowDays; } }

// The simulator's range-control settings from SWG Assist's settings (the defaults where one is not set).
export function simSettingsFrom(cfg: any, runWindow?: 'sun' | 'sunOffset'): SimSettings {
    const s: SimSettings = Object.assign({}, DEFAULT_SIM_SETTINGS, { cycle: Object.assign({}, DEFAULT_SIM_SETTINGS.cycle) });
    const num = (x: any) => typeof x === 'number' && isFinite(x);
    if (cfg) {
        if (num(cfg.fcLow)) s.low = cfg.fcLow;
        if (num(cfg.fcHigh)) s.high = cfg.fcHigh;
        if (num(cfg.windowDays) && cfg.windowDays > 0) s.windowDays = cfg.windowDays;
        if (num(cfg.projectionWeight)) s.projectionWeight = cfg.projectionWeight;
        if (num(cfg.bandBiasPerDay)) s.biasPerDay = cfg.bandBiasPerDay;
        if (num(cfg.overshootPpmPerDay)) s.overshootPpmPerDay = cfg.overshootPpmPerDay;
        if (typeof cfg.bandPeakCap === 'boolean') s.peakCap = cfg.bandPeakCap;
        if (typeof cfg.bandIntegral === 'boolean') s.integral = cfg.bandIntegral ? 0.3 : 0;
        if (typeof cfg.bandScaledBias === 'boolean') s.scaledBias = cfg.bandScaledBias;
    }
    if (runWindow) s.runWindow = runWindow;
    return s;
}

export const autoSwgBench = new AutoSwgBench();
