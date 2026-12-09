/*  nodejs-poolController.  An application to control pool equipment.
Copyright (C) 2016, 2017, 2018, 2019, 2020, 2021, 2022.  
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
import * as express from "express";
import * as os from "os";
import * as extend from "extend";

import { state, ICircuitState, LightGroupState, ICircuitGroupState, ChemicalDoseState, ChlorinatorState } from "../../../controller/State";
import { sys } from "../../../controller/Equipment";
import { utils } from '../../../controller/Constants';
import { systemStatus } from "../../../controller/SystemStatus";
import { pumpPower } from "../../../controller/PumpPower";
import { logger } from "../../../logger/Logger";
import { DataLogger } from "../../../logger/DataLogger";
import { conn } from "../../../controller/comms/Comms";
import { config } from "../../../config/Config";

import { ServiceParameterError } from "../../../controller/Errors";
import { readShadow, recordShadow, ShadowFetch, SHADOW_KEEP_DAYS, SHADOW_MAX_AGE_MS } from "../../../controller/SwgAssistShadow";
import { checkTrigger, makeEstimator } from "../../../controller/SwgAssistTrigger";
import type { BuiltInNumbers } from "../../../controller/SwgAssistEstimator";
import { buildCombinedHistory, buildProjectionAccuracy, buildTune, buildWhatIfSweep, cachedPageHtml, cleanTestSetAsOf, computeRecommendation, computeSwgCapacity, formatLocalDateTime, latestCheckMs, minutesToHHMM, missedScheduledCheck, nextScheduledCheck, nextWindowStartAfter, releaseCalculationCaches } from "../../../controller/AutoSwgService";
import type { CleanTest } from "../../../controller/SwgAssistTests";
import type { AutoSwgParams, PageReadings } from "../../../controller/AutoSwgService";
import { appendTuneHistory, markLastTuneApplied, markLastTuneHeld, readTuneHistory } from "../../../controller/AutoSwgTuneHistory";
import type { TuneResult } from "../../../controller/AutoSwgService";
import { evaluateAutoTuneApply } from "../../../controller/AutoSwgAutoTune";
import { SingleFlightTune, TuneRunBy } from "../../../controller/AutoSwgTuneRun";
import { getAutoSwgReadiness, registerAutoSwgReadiness } from "../../../controller/AutoSwgReadiness";
import { saltHistory, stormEventStatus } from "../../../controller/AutoSwgSaltHistory";
import { AutoSwgWatch, inRunWindow, minutesOfDayIn } from "../../../controller/AutoSwgWatch";
import { projectionLog, updateHourlyProjection, updateProjectionPoints } from "../../../controller/AutoSwgProjection";
import type { SaltAddition } from "../../../controller/AutoSwgSaltHistory";
import { buildSteps, rangeSince } from "../../../controller/AutoSwgSteps";
import { appendAutoSwgHistory, logAutoSwgSettingChanges, readAutoSwgHistory, snapshotAutoSwgSettings, toLocalSwgEntries, AutoSwgApplyTrigger, AUTO_SWG_ALGORITHM_VERSION } from "../../../controller/AutoSwgHistory";
import { archivedChlorineAdditions, archivedCyaReadings, archivedFcReadings, archivedSaltAdditions, archivedSwgEvents, archivedWaterTemps, saltAdditionPpm, isPoolMathArchiveCurrent, syncPoolMathArchive } from "../../../controller/PoolMathArchive";
import { migrateToChlorinatorLog } from "../../../controller/AutoSwgMigration";
import { SUPER_CHLOR_APPLY_REFUSED, SUPER_CHLOR_HELD, SUPER_CHLOR_HOLD_NOTE, normalSwgPct, superChlorHoldUpdate, superChlorOn } from "../../../controller/AutoSwgSuperChlorHold";
import { chlorinatorLog } from "../../../controller/ChlorinatorLog";
import { chlorinatorPowerLog } from "../../../controller/ChlorinatorPowerLog";
import { cellUsageInfo, firstChlorinatorId, recountCellUsage, setChlorinatorPowerSource, setOwnSwgEntriesSource } from "../../../controller/ChlorinatorLogService";
import { poolMathSwgLogStatus, setPoolMathSwgFeeder, submitPoolMathSwgEntry } from "../../../controller/PoolMathSwgLogService";
import { onPoolMathUpdated, poolMathHistory, poolMathHistoryKinds, poolMathSyncStatus, requestPoolMathRefresh } from "../../../controller/PoolMathSync";
import { ChlorinatorStateMessage } from "../../../controller/comms/messages/status/ChlorinatorStateMessage";
import { weatherHistory } from "../../../controller/WeatherHistory";

// The hourly weather log (see WeatherHistory.ts): the station named in the `weather` section of config.json is read once an hour. It does nothing
// until that section is enabled and has a station id and an API key.
const WEATHER_FIRST_DELAY_MS = 4 * 60 * 1000;
const WEATHER_MS = 60 * 60 * 1000;
let weatherTimer: NodeJS.Timeout | undefined;
export function armWeatherLog(delayMs: number = WEATHER_FIRST_DELAY_MS) {
    if (typeof weatherTimer !== 'undefined') clearTimeout(weatherTimer);
    weatherTimer = setTimeout(() => {
        weatherHistory.sync(config.getSection('weather'))
            .then(n => { if (n > 0) logger.verbose(`Weather: ${n} hour${n === 1 ? '' : 's'} added or updated.`); })
            .catch(err => logger.error(`Weather: reading the station failed: ${err.message}`))
            .finally(() => armWeatherLog(WEATHER_MS));
    }, delayMs);
    weatherTimer.unref();
}
import { initPoolAssistRoutes, poolAssistHost, setPoolAssistSources } from "../../../controller/plugins/PoolAssist";
import { sensorHistory, stationAirFill } from "../../../controller/SensorHistory";
import { rebuildConditionBackfill } from "../../../controller/ConditionSample";
import { tempHistory } from "../../../controller/TempHistory";

// The SWG Assist Model Bench's hourly inputs (the Pool Assist plugin, packages/pool-assist). Each is read only when the bench fits or scores, and a source that
// throws or has nothing simply leaves that input missing in the bench's rows.
//   weather      the hourly weather log (sunlight, rain), as the station is configured in the `weather` section
//   water temp   the pool body's hourly mean while the pump ran (TempHistory), from the first hour asked for
//   pump         the seconds a pump ran in each hour: the longest-running pump of the hour, so no pump id is set here and a second pump
//                (a booster, say) is not added on top of the filter pump
setPoolAssistSources({ weatherHours: (from, to) => weatherHistory.hours(config.getSection('weather'), from, to) });
setPoolAssistSources({ waterTempHours: (from, to) => {
    const days = Math.max(1, Math.ceil((Date.now() - from) / 86400000) + 1);
    const r = tempHistory.range(1, days, false);
    const out: { t: number; v: number }[] = [];
    for (let i = 0; i < r.t.length; i++) if (r.t[i] >= from && r.t[i] < to && typeof r.v[i] === 'number') out.push({ t: r.t[i], v: r.v[i] });
    return out;
} });
//   solar sensor the solar array sensor (a black sensor beside the collectors) and the air temperature sensor, hourly (SensorHistory.ts), with the
//                seconds solar ran in the hour where known
setPoolAssistSources({ sensorHours: (from, to) => sensorHistory.benchHours(from, to) });
setPoolAssistSources({ pumpHours: (from, to) => {
    const byHour = new Map<number, number>();
    for (const h of pumpPower.hours(from, to)) byHour.set(h.t, Math.max(byHour.get(h.t) || 0, Math.min(3600, h.on)));
    return Array.from(byHour.keys()).sort((x, y) => x - y).map(t => ({ t: t, seconds: byHour.get(t) }));
} });
import { historyRegistry, parseHistoryQuery } from "../../../controller/History";
import { registerBuiltInHistorySources } from "../../../controller/HistorySources";
import { autoSwgHistorySource } from "../../../controller/AutoSwgHistorySource";

// 'HH:MM' wall-clock time of `dt` in `timeZone`.
function formatHHMMInZone(dt: Date, timeZone: string): string {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
    const parts: any = {};
    for (const p of dtf.formatToParts(dt)) parts[p.type] = p.value;
    return `${parts.hour}:${parts.minute}`;
}

// Prefer the actual configured schedule's run window over the hand-typed
// swgStartTime/swgStopTime fields, so the capacity calculation can't silently drift
// out of sync with when the pump/SWG really runs. The pump is guaranteed to run at
// least as long as the SWG schedule, so the schedule's start/end times are the more
// reliable source of truth when one is configured (see AutoSwg.scheduleId in
// controller/Equipment.ts).
//
// For a sunrise/sunset-based schedule, the schedule's own startTime/endTime config
// fields are just static minutes-of-day (whatever sunrise/sunset happened to be when
// the schedule was last saved) -- the actual daily run window is recalculated by
// ScheduleTime.calcSchedule() (see controller/State.ts) from the day's real sunrise/
// sunset. Prefer that live, already-calculated window so the capacity/duty-cycle math
// tracks the real (seasonally shifting) window instead of drifting away from it; fall
// back to the static minutes only if today's window hasn't been calculated yet.
// When the step to the maintenance % should happen. At the end of the target period, unless that falls while the SWG is off (outside its run window): then
// nothing could change at that moment, so the step is set for one minute after the SWG next starts, when the new % first matters and while it is running, and
// the displayed time says so. A window that runs past midnight is left alone.
function autoSwgStepTime(target: Date): Date {
    try {
        let cfg = sys.autoSwg, win = resolveAutoSwgRunWindow(cfg);
        let toMin = (s: string) => { let m = /^(\d{1,2}):(\d{2})/.exec(s || ''); return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : NaN; };
        let a = toMin(win.swgStartTime), b = toMin(win.swgStopTime);
        if (isNaN(a) || isNaN(b) || b <= a) return target;
        let t = minutesOfDayIn(cfg.timezone, target.getTime());
        if (t >= a && t < b) return target;
        // by the clock of the zone, so the day the clocks change does not move it an hour
        return new Date(nextWindowStartAfter(target, win.swgStartTime, cfg.timezone).getTime() + 60000);
    }
    catch (err) { return target; }
}

// The run window the calculation will use (a selected schedule's own window wins over the typed times) and how many ppm/day the SWG makes in it at its
// 100% setting. For the settings page; it changes nothing.
export function autoSwgRunWindowInfo() {
    try {
        let cfg = sys.autoSwg;
        let win = resolveAutoSwgRunWindow(cfg);
        let cap = computeSwgCapacity({ gallons: cfg.gallons, swgLbsPerDay: cfg.swgLbsPerDay, swgStartTime: win.swgStartTime, swgStopTime: win.swgStopTime });
        return { start: win.swgStartTime, stop: win.swgStopTime, hours: cap.hours, ppmPerDayAtFull: cap.ppmPerDayAtFull, note: win.scheduleNote };
    }
    catch (err) { return undefined; }
}

function resolveAutoSwgRunWindow(cfg: typeof sys.autoSwg): { swgStartTime: string; swgStopTime: string; scheduleNote?: string } {
    let swgStartTime = cfg.swgStartTime;
    let swgStopTime = cfg.swgStopTime;
    let scheduleNote: string;
    if (cfg.scheduleId >= 0) {
        let sched = sys.schedules.toArray().find(s => s.id === cfg.scheduleId);
        if (sched && !sched.disabled) {
            let ssched = state.schedules.getItemById(sched.id, false);
            // Force today's window to be (re)calculated now rather than trusting the
            // periodic status-check timer to have already refreshed it recently --
            // calcSchedule() is a no-op if it's already current for today.
            ssched.scheduleTime.calcSchedule(state.time, sched);
            let calcStart = ssched.scheduleTime.startTime;
            let calcEnd = ssched.scheduleTime.endTime;
            if (calcStart && calcEnd && calcEnd.getTime() > calcStart.getTime()) {
                swgStartTime = formatHHMMInZone(calcStart, cfg.timezone);
                swgStopTime = formatHHMMInZone(calcEnd, cfg.timezone);
                scheduleNote = `Run window ${swgStartTime}-${swgStopTime} taken from today's calculated window for schedule #${sched.id} (circuit ${sched.circuit}).`;
            }
            else if (typeof sched.startTime === 'number' && typeof sched.endTime === 'number' && sched.endTime > sched.startTime) {
                swgStartTime = minutesToHHMM(sched.startTime);
                swgStopTime = minutesToHHMM(sched.endTime);
                scheduleNote = `Run window ${swgStartTime}-${swgStopTime} taken from schedule #${sched.id}'s configured (not yet recalculated) times (circuit ${sched.circuit}).`;
            }
            else {
                scheduleNote = `Configured schedule #${cfg.scheduleId} has no calculable run window -- falling back to the manually-entered run window (${swgStartTime}-${swgStopTime}).`;
            }
        }
        else {
            scheduleNote = `Configured schedule #${cfg.scheduleId} is missing or disabled -- falling back to the manually-entered run window (${swgStartTime}-${swgStopTime}).`;
        }
    }
    return { swgStartTime, swgStopTime, scheduleNote };
}

// Set just before the SWG Assist apply route changes the setpoint, so the change it
// causes (which the setpoint hook below would otherwise see, possibly again when
// the panel echoes it back) isn't also logged as a manual one.
let autoSwgApplyInFlight: { pct: number; at: number } | undefined;
// Set when the settings are saved with Away protection newly turned on or off: the first automatic apply after it is something you just did on purpose, so it
// is not flagged as an unreviewed change (the red banner) and is explained in a plain note instead.
let autoSwgAwayToggle: { at: number; on: boolean } | undefined;
export function noteAutoSwgAwayToggled(on: boolean) { autoSwgAwayToggle = { at: Date.now(), on: on }; }
const AUTO_SWG_APPLY_ECHO_MS = 2 * 60 * 1000;

// Logs a change to the SWG Assist chlorinator's pool setpoint that didn't come from
// the apply route (API, socket, MQTT, or a panel message).
function logManualSwgChange(previousPct: number, pct: number) {
    try {
        let cfg = sys.autoSwg;
        let win = resolveAutoSwgRunWindow(cfg);
        let capacity: { ppmPerDayAtFull: number; hours: number };
        try { capacity = computeSwgCapacity({ gallons: cfg.gallons, swgLbsPerDay: cfg.swgLbsPerDay, swgStartTime: win.swgStartTime, swgStopTime: win.swgStopTime }); }
        catch (err) { logger.warn(`SWG Assist: logging a manual SWG % change without a ppm/day figure: ${err.message}`); }
        recordAutoSwgChange({
            source: 'manual',
            appliedAt: new Date().toISOString(),
            appliedPct: pct,
            previousPct: previousPct,
            ppmPerDay: capacity && isFinite(capacity.ppmPerDayAtFull) ? Math.round(capacity.ppmPerDayAtFull * pct) / 100 : undefined,
            hrs: capacity ? capacity.hours : undefined,
            inputs: {
                gallons: cfg.gallons,
                swgLbsPerDay: cfg.swgLbsPerDay,
                swgStartTime: win.swgStartTime,
                swgStopTime: win.swgStopTime,
                timezone: cfg.timezone,
                runWindowNote: win.scheduleNote,
            },
        });
    }
    catch (err) { logger.error(`SWG Assist: SWG % changed to ${pct}% but could not write the history log: ${err.message}`); }
}

// Clears every field a Check Now (/recommend) sets, leaving lastApplied*/step* untouched.
// Used both by /state/autoSwg/cancel (an explicit dismiss) and by a manual setpoint change
// (which makes the preview stale -- its "current %" input no longer holds, and its
// recommendation was passed over), so the calculation screen doesn't keep showing a
// no-longer-relevant preview alongside the "what's actually running now" status.
function clearAutoSwgCalculation() {
    state.autoSwg.pending = false;
    state.autoSwg.lastCheckedAt = undefined;
    state.autoSwg.currentPct = undefined;
    state.autoSwg.recommendedPct = undefined;
    state.autoSwg.maintenancePct = undefined;
    state.autoSwg.avgConsumptionPpmPerDay = undefined;
    state.autoSwg.avgConsumptionSummary = undefined;
    state.autoSwg.avgWindowStart = undefined;
    state.autoSwg.avgWindowEnd = undefined;
    state.autoSwg.projectedCurrentFc = undefined;
    state.autoSwg.details = undefined;
    state.autoSwg.rationale = undefined;
    state.autoSwg.targetWarning = undefined;
    state.autoSwg.targetInfo = undefined;
    state.autoSwg.staleFcNote = undefined;
    state.autoSwg.saltNote = undefined;
    state.autoSwg.fcAnomalyNote = undefined;
    state.autoSwg.ratingNote = undefined;
    state.autoSwg.error = undefined;
}

// Automatic step: after applying a % that differs from maintenance (catching up toward
// targetFc from below, or backing off toward it from above), move to the maintenance %
// once the target period has passed -- the direction depends on which side of maintenance the
// applied % was on. The due time and % live in state.autoSwg (persisted); this timer is
// re-armed from them at startup.
const AUTO_SWG_STEP_MIN_DELAY_MS = 60 * 1000;
const AUTO_SWG_STEP_RETRY_MS = 5 * 60 * 1000;
const AUTO_SWG_TIMER_MAX_MS = 2 * 24 * 60 * 60 * 1000;
let autoSwgStepTimer: NodeJS.Timeout | undefined;

// The PoolMath SWG log (PoolMathSwgLogService.ts) takes its SWG changes from SWG Assist while SWG Assist runs the only chlorinator: each PoolMath
// entry then has exactly the time, %, rate and hours of SWG Assist's own record, and the writer stops watching the % setting. Looked at again on
// every (re)arm of the automatic check (start and every settings save) and every 10 minutes with the alerts.
function updateAutoSwgPoolMathFeeder() {
    try {
        const chlors = sys.chlorinators.toArray();
        const feeds = sys.autoSwg.enabled && chlors.length === 1 && chlors[0].id === sys.autoSwg.chlorinatorId;
        setPoolMathSwgFeeder(feeds ? 'SWG Assist' : undefined);
    }
    catch (err) { logger.warn(`SWG Assist: could not register with the PoolMath SWG log: ${err.message}`); }
}
// Writes an SWG % change (an apply, a step or a manual change) to the history, and hands it to the PoolMath SWG log when it is one the
// calculation reads as an SWG entry (the same test as toLocalSwgEntries: a %, a rate and hours).
function recordAutoSwgChange(record: Parameters<typeof appendAutoSwgHistory>[0]) {
    appendAutoSwgHistory(record);
    if (typeof record.appliedPct !== 'number' || typeof record.ppmPerDay !== 'number' || typeof record.hrs !== 'number') return;
    try { submitPoolMathSwgEntry({ ts: record.appliedAt, percent: record.appliedPct, hours: record.hrs, ppmPerDay: record.ppmPerDay }); }
    catch (err) { logger.warn(`SWG Assist: could not hand the change to the PoolMath SWG log: ${err.message}`); }
}

// The cycle settings of the chlorinator SWG Assist controls (the one chosen, otherwise the first), for the cycle count of what the cell made (see AutoSwgCycleCount.ts).
function autoSwgChlorCycle(cfg: typeof sys.autoSwg): { id: number; cycleHours: number; restartsOnPower: boolean; burstFirst: boolean } | undefined {
    try {
        const chlors = sys.chlorinators.toArray();
        const chlor = chlors.find(c => c.id === cfg.chlorinatorId) || chlors[0];
        if (!chlor || !(chlor.cycleHours > 0)) return undefined;
        return { id: chlor.id, cycleHours: chlor.cycleHours, restartsOnPower: chlor.cycleRestartsOnPower, burstFirst: chlor.burstFirst };
    }
    catch (err) { return undefined; }
}

// Super chlorinate on the chlorinator SWG Assist controls (see AutoSwgSuperChlorHold.ts).
function autoSwgSuperChlorOn(): boolean {
    try {
        const id = sys.autoSwg.chlorinatorId;
        if (typeof id !== 'number' || id < 0) return false;
        const chlor = sys.chlorinators.toArray().find(c => c.id === id);
        if (!chlor) return false;
        return superChlorOn(state.chlorinators.getItemById(id, false), chlor.body);
    }
    catch (err) { return false; }
}
// The normal % now (the setpoint during a run, not the 100% output); the last % shown when the chlorinator can't be read.
function autoSwgNormalPct(): number | undefined {
    try {
        const id = sys.autoSwg.chlorinatorId;
        const chlor = typeof id === 'number' ? sys.chlorinators.toArray().find(c => c.id === id) : undefined;
        const pct = chlor ? normalSwgPct(state.chlorinators.getItemById(chlor.id, false)) : undefined;
        return typeof pct === 'number' ? pct : state.autoSwg.currentPct;
    }
    catch (err) { return state.autoSwg.currentPct; }
}
// Holds an automatic change while super chlorinate is on: recorded in the history as held, and remembered so a check is made up when the run ends.
function holdForSuperChlor(what: string, pct: number, trigger?: AutoSwgApplyTrigger) {
    const now = new Date().toISOString();
    logger.info(`SWG Assist: ${what} of ${pct}% held: super chlorinate is on. A check is made up when it ends.`);
    try {
        appendAutoSwgHistory({ source: 'held', held: SUPER_CHLOR_HELD, trigger: trigger, algorithm: AUTO_SWG_ALGORITHM_VERSION, appliedAt: now, recommendedPct: pct, previousPct: autoSwgNormalPct() });
    }
    catch (err) { logger.error(`SWG Assist: could not write the held change to the history: ${err.message}`); }
    state.autoSwg.superChlorHeldAt = now;
    state.autoSwg.superChlorHold = true;
    state.autoSwg.emitEquipmentChange();
}
// Looks at the hold again (every 10 minutes with the dashboard alerts, at start, and with each calculation). When a run that held a change has ended, one
// automatic check is made up shortly after (as for a check missed while njsPC was not running), and a step that came due during the run is taken.
function updateAutoSwgSuperChlorHold() {
    try {
        const u = superChlorHoldUpdate(autoSwgSuperChlorOn(), state.autoSwg.superChlorHeldAt);
        let changed = false;
        if (state.autoSwg.superChlorHold !== u.hold) { state.autoSwg.superChlorHold = u.hold; changed = true; }
        if (u.clearHeldAt) { state.autoSwg.superChlorHeldAt = undefined; changed = true; }
        if (changed) state.autoSwg.emitEquipmentChange();
        if (u.makeUp) {
            logger.info('SWG Assist: super chlorinate ended after holding a change; making up the automatic check shortly.');
            armAutoSwgAutoCheck(0, AUTO_SWG_AUTO_CHECK_MIN_DELAY_MS);
            armAutoSwgStep();
        }
    }
    catch (err) { logger.warn(`SWG Assist: could not update the super chlorinate hold: ${err.message}`); }
}

function clearAutoSwgStep() {
    if (autoSwgStepTimer) clearTimeout(autoSwgStepTimer);
    autoSwgStepTimer = undefined;
    if (state.autoSwg.stepAt || typeof state.autoSwg.stepPct !== 'undefined') {
        state.autoSwg.stepAt = undefined;
        state.autoSwg.stepPct = undefined;
        state.autoSwg.emitEquipmentChange();
    }
}

function armAutoSwgStep(minDelayMs: number = 0) {
    if (autoSwgStepTimer) clearTimeout(autoSwgStepTimer);
    autoSwgStepTimer = undefined;
    let at = state.autoSwg.stepAt ? new Date(state.autoSwg.stepAt).getTime() : NaN;
    if (isNaN(at) || typeof state.autoSwg.stepPct !== 'number') return;
    // Wake at least every couple of days so a long target window never overflows setTimeout.
    let delay = Math.min(Math.max(at - Date.now(), minDelayMs), AUTO_SWG_TIMER_MAX_MS);
    autoSwgStepTimer = setTimeout(() => { runAutoSwgStep().catch(err => logger.error(`SWG Assist: step failed: ${err.message}`)); }, delay);
}

async function runAutoSwgStep() {
    autoSwgStepTimer = undefined;
    let at = state.autoSwg.stepAt ? new Date(state.autoSwg.stepAt).getTime() : NaN;
    let pct = state.autoSwg.stepPct;
    if (isNaN(at) || typeof pct !== 'number') return;
    if (!sys.autoSwg.autoStepEnabled) { clearAutoSwgStep(); return; }
    if (Date.now() < at) { armAutoSwgStep(); return; }
    let cfg = sys.autoSwg;
    if (cfg.chlorinatorId < 0) { clearAutoSwgStep(); return; }
    // Held while super chlorinate is on; the step stays due and is taken when the run ends (updateAutoSwgSuperChlorHold).
    if (autoSwgSuperChlorOn()) { holdForSuperChlor('the step', pct, 'step'); return; }
    let previous = state.autoSwg.currentPct;
    let direction = pct > previous ? 'up' : 'down';
    autoSwgApplyInFlight = { pct: pct, at: Date.now() };
    try { await sys.board.chlorinator.setChlorAsync({ id: cfg.chlorinatorId, poolSetpoint: pct }); }
    catch (err) {
        autoSwgApplyInFlight = undefined;
        logger.error(`SWG Assist: step ${direction} to ${pct}% failed (${err.message}); retrying in ${AUTO_SWG_STEP_RETRY_MS / 60000} minutes.`);
        armAutoSwgStep(AUTO_SWG_STEP_RETRY_MS);
        return;
    }
    logger.info(`SWG Assist: stepped SWG ${direction} to the maintenance ${pct}% now that the target period has ended.`);
    // A step is an apply too: the notes about the end of Away protection have done their job by now.
    state.autoSwg.awayChangeNote = undefined;
    if (!cfg.awayActive && cfg.awayEndedNote) cfg.clearAwayEnded();
    state.autoSwg.lastAppliedAt = new Date().toISOString();
    state.autoSwg.lastAppliedPct = pct;
    state.autoSwg.currentPct = pct;
    // This step has no calculation of its own (it's just moving to the already-known
    // maintenance %), so give it its own one-line explanation rather than leaving whatever
    // rationale happened to be sitting there from an unrelated, possibly much older check.
    state.autoSwg.lastAppliedRationale = [`Automatically stepped ${direction} to the maintenance ${pct}% now that the target period ended (from ${previous}%).`];
    // The original glide-to-target completed (that's what this step is) -- there's no
    // longer an in-flight deadline to refine toward, just steady maintenance.
    let completedTargetDate = state.autoSwg.lastAppliedTargetDate;
    state.autoSwg.lastAppliedTargetDate = undefined;
    state.autoSwg.lastAppliedTargetWarning = undefined;
    state.autoSwg.lastAppliedTargetInfo = undefined;
    state.autoSwg.lastAppliedStaleFcNote = undefined;
    state.autoSwg.lastAppliedFcAnomalyNote = undefined;
    state.autoSwg.lastAppliedBandMode = undefined;
    state.autoSwg.lastAppliedProjectedFc = undefined;
    state.autoSwg.lastAppliedAvgConsumption = undefined;
    state.autoSwg.lastAppliedBandReachAt = undefined;
    state.autoSwg.lastAppliedBandStaleAt = undefined;
    state.autoSwg.lastAppliedRatingNote = undefined;
    try {
        let win = resolveAutoSwgRunWindow(cfg);
        let capacity: { ppmPerDayAtFull: number; hours: number };
        try { capacity = computeSwgCapacity({ gallons: cfg.gallons, swgLbsPerDay: cfg.swgLbsPerDay, swgStartTime: win.swgStartTime, swgStopTime: win.swgStopTime }); }
        catch (err) { logger.warn(`SWG Assist: logging the step without a ppm/day figure: ${err.message}`); }
        recordAutoSwgChange({
            source: 'auto',
            trigger: 'step',
            appliedAt: state.autoSwg.lastAppliedAt,
            appliedPct: pct,
            recommendedPct: pct,
            previousPct: previous,
            ppmPerDay: capacity && isFinite(capacity.ppmPerDayAtFull) ? Math.round(capacity.ppmPerDayAtFull * pct) / 100 : undefined,
            hrs: capacity ? capacity.hours : undefined,
            inputs: { gallons: cfg.gallons, swgLbsPerDay: cfg.swgLbsPerDay, swgStartTime: win.swgStartTime, swgStopTime: win.swgStopTime, timezone: cfg.timezone, runWindowNote: win.scheduleNote },
            outputs: { autoStep: true, direction: direction, targetFc: state.autoSwg.lastAppliedTargetFc, targetDate: completedTargetDate },
        });
    }
    catch (err) { logger.error(`SWG Assist: stepped ${direction} to ${pct}% but could not write the history log: ${err.message}`); }
    clearAutoSwgStep();
}

// What a recommendation run should aim at:
//  'new'    -- a new target from today's configured FC, in the above/below days window
//              that applies (Check Now: starts a fresh target and deadline)
//  'refine' -- stay on course for the in-flight target no matter what (Refresh: re-works
//              the % against the original FC and deadline with fresh PoolMath data)
//  'auto'   -- either, decided by where the projected FC is: more than the configured
//              new-target-date threshold from the target FC starts a new target date, otherwise it
//              refreshes the in-flight one (Refresh and Apply, and the periodic check)
type AutoSwgCheckMode = 'new' | 'refine' | 'auto';

// Runs a Check Now-style recommendation against the configured PoolMath page and
// populates state.autoSwg with the result -- shared by every way of asking for one, and by
// the fully-automatic mode's periodic check, so they can't drift apart.
// Today's sunrise and sunset as 'HH:MM' in `timeZone`, for weighting consumption by daylight;
// empty (so time is counted by the clock) when the controller's location isn't set up.
function autoSwgSunTimes(timeZone: string): { sunrise?: string; sunset?: string } {
    try {
        if (state.heliotrope.isValid && state.heliotrope.sunrise && state.heliotrope.sunset) {
            return { sunrise: formatHHMMInZone(state.heliotrope.sunrise, timeZone), sunset: formatHHMMInZone(state.heliotrope.sunset, timeZone) };
        }
    }
    catch (err) { logger.warn(`SWG Assist: could not read today's sunrise/sunset: ${err.message}`); }
    return {};
}

// Rounds an HH:MM time of day to the nearest 10 minutes, so a real change to the run window counts but the minute or two a
// sunrise or sunset based window drifts each day does not. Anything else (for example '7am') is used as it is.
function windowKeyTime(t: string): string {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
    if (!m) return String(t || '');
    const mins = Math.round((parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) / 10) * 10;
    return `${Math.floor(mins / 60) % 24}:${mins % 60}`;
}
// The settings that decide what a calculation aims at or how it computes (see
// lastAppliedSettingsKey): changing any of them changes the number a Refresh would give,
// so it shouldn't be skipped for want of a new FC reading. That includes the run window the
// calculation uses, whether typed in or taken from the selected SWG schedule, to the nearest 10
// minutes: editing the schedule counts, the daily drift of a sunrise or sunset based window does not.
// What the calculation says about Away protection: while it is on, the vacation target and what it goes back to; for three days after it ended, what ending it did.
function autoSwgAwayParams(cfg: typeof sys.autoSwg): { active: boolean; normalTargetFc?: number; normalTargetText?: string; endedNote?: string; maintMultiplier?: number } {
    if (cfg.awayActive) return { active: true, normalTargetFc: cfg.normalTargetFc, normalTargetText: cfg.normalTargetText, maintMultiplier: cfg.awayMaintMultiplier };
    const endedAt = cfg.awayEndedAt ? new Date(cfg.awayEndedAt).getTime() : NaN;
    if (cfg.awayEndedNote && !isNaN(endedAt) && Date.now() - endedAt < 3 * 86400000) return { active: false, endedNote: cfg.awayEndedNote };
    return { active: false };
}
// Range control for the calculation (see SwgAssistBand.ts): only while the mode is 'band' and Away protection is off. The coasting state is the one the last apply left.
function autoSwgBandParams(cfg: typeof sys.autoSwg): AutoSwgParams['band'] | undefined {
    if (!cfg.bandActive) return undefined;
    return { low: cfg.fcLow, high: cfg.fcHigh, biasPerDay: cfg.bandBiasPerDay, boostPeriods: cfg.bandBoostPeriods, coasting: state.autoSwg.bandCoasting, peakCap: cfg.bandPeakCap, integral: cfg.bandIntegral ? 0.3 : 0, scaledBias: cfg.bandScaledBias, highHoldDays: cfg.bandHighHoldDays };
}
function autoSwgSettingsKey(): string {
    let cfg = sys.autoSwg;
    let start = cfg.swgStartTime, stop = cfg.swgStopTime;
    try { const win = resolveAutoSwgRunWindow(cfg); start = win.swgStartTime; stop = win.swgStopTime; }
    catch (err) { /* the typed-in window is the fallback */ }
    return [
        cfg.controlMode, cfg.fcLow, cfg.fcHigh, cfg.bandBiasPerDay, cfg.bandBoostPeriods, cfg.bandPeakCap, cfg.bandIntegral, cfg.bandScaledBias, cfg.bandHighHoldDays, cfg.effectiveTargetFc, cfg.targetPeriodsAbove, cfg.targetPeriodsBelow, cfg.newTargetDateThresholdPpm,
        cfg.windowDays, cfg.gallons, cfg.swgLbsPerDay, cfg.timezone, cfg.daytimeLossSharePct, cfg.creditChlorineAdditions, cfg.fcAnomalyTolerancePpm, cfg.projectionWeight, cfg.projectionTaperStartDays, cfg.projectionTaperEndDays, cfg.overshootPpmPerDay, cfg.protectOvernightLow, cfg.nightBurnRatio, cfg.burnTempAdjust, cfg.stormResponseEnabled, cfg.stormMaxExtraPct, cfg.awayStatus, cfg.awayMaintMultiplier,
        cfg.shareCode, cfg.poolName, cfg.scheduleId, windowKeyTime(start), windowKeyTime(stop)
    ].concat(cfg.outputFactor !== 1 ? [`of=${cfg.outputFactor}`] : []).join('|');   // the output factor only when set, so the key is unchanged with the default
}

// Resolves to a skip message (and changes nothing) when a Refresh has no new FC reading to
// work from, otherwise undefined.
async function runAutoSwgRecommendation(mode: AutoSwgCheckMode, extraRationaleNote?: string): Promise<string | undefined> {
    // the time every model at this check works from (SwgAssistTrigger.ts)
    const triggerAt = checkTrigger.begin();
    let cfg = sys.autoSwg;
    if (!cfg.shareCode) throw new ServiceParameterError('SWG Assist is not configured: shareCode is required.', 'autoSwg', 'shareCode', cfg.shareCode);
    // The in-flight target (the last apply's FC and deadline), if there's one still ahead.
    let inFlight: { targetFc: number; targetDate: Date; strayPpm: number } | undefined;
    let targetChangeNote: string | undefined;
    if (mode !== 'new') {
        let at = state.autoSwg.lastAppliedTargetDate ? new Date(state.autoSwg.lastAppliedTargetDate).getTime() : NaN;
        if (mode === 'refine') {
            if (!state.autoSwg.lastAppliedTargetDate) throw new ServiceParameterError('There is no in-flight SWG Assist target to refine toward -- apply a recommendation first.', 'autoSwg', 'lastAppliedTargetDate', state.autoSwg.lastAppliedTargetDate);
            // With no pending step to clear it (auto-step off), a deadline can pass and
            // linger -- there's nothing left to re-aim at, and a non-positive window would
            // quietly degrade to the maintenance % rather than say so.
            if (isNaN(at) || at <= Date.now()) throw new ServiceParameterError('The target date of the last SWG Assist apply has already passed, so there is nothing left to refine toward -- run Check Now to start a new target.', 'autoSwg', 'lastAppliedTargetDate', state.autoSwg.lastAppliedTargetDate);
        }
        // A Target FC changed since the last apply is a request for a new target: staying on course for the old one would ignore what you just set (and
        // the pending step would keep naming the old target). Refine is the explicit "stay on the in-flight target" and keeps it.
        let lastTarget = state.autoSwg.lastAppliedTargetFc;
        let lastPeriods = state.autoSwg.lastAppliedPeriodsKey;
        if (cfg.bandActive) { /* range control has no target or deadline to change, so there is nothing to say */ }
        else if (mode === 'auto' && typeof lastTarget === 'number' && Math.abs(cfg.effectiveTargetFc - lastTarget) > 1e-9) {
            targetChangeNote = `The target in force changed from ${lastTarget} to ${cfg.effectiveTargetFc} ppm since the last apply${cfg.awayActive ? ' (the vacation target, with Away protection on)' : ''}, so this starts a new target instead of staying on course for the old one.`;
        }
        else if (mode === 'auto' && typeof lastPeriods === 'string' && lastPeriods !== `${cfg.targetPeriodsAbove}|${cfg.targetPeriodsBelow}`) {
            targetChangeNote = `The Run Periods to Target were changed (above|below: ${lastPeriods.replace('|', ' | ')} to ${cfg.targetPeriodsAbove} | ${cfg.targetPeriodsBelow}) since the last apply, so this starts a new target instead of staying on course for the old one.`;
        }
        else if (!isNaN(at) && at > Date.now() && typeof state.autoSwg.lastAppliedTargetFc === 'number') {
            inFlight = { targetFc: state.autoSwg.lastAppliedTargetFc, targetDate: new Date(at), strayPpm: mode === 'refine' ? Infinity : cfg.newTargetDateThresholdPpm };
        }
    }
    let { swgStartTime, swgStopTime, scheduleNote } = resolveAutoSwgRunWindow(cfg);
    let sunTimes = autoSwgSunTimes(cfg.timezone);
    let chlorRecord = sys.chlorinators.toArray().find(c => c.id === cfg.chlorinatorId);
    let schlor = chlorRecord ? state.chlorinators.getItemById(chlorRecord.id, false) : undefined;
    // The storm response: whether it may act on a salt drop now (it must be on, the return to the maintenance % must be on so the extra ends by
    // itself, and one event may only keep the SWG raised for stormMaxDays; see stormEventStatus).
    let saltDrop = saltHistory.recentDrop(Date.now(), autoSwgSaltAdditions());
    // The fall the storm response may act on is measured only from the last FC reading on: dilution before that reading is already in it (on the
    // 2026-11 trip a fall before the last test, counted again, ran the SWG 10 points higher for days). The reading is the newest in the local archive;
    // computeRecommendation checks it against the reading it fetches (see stormSaltDropFor).
    let lastArchivedFc = archivedFcReadings().reduce((m, r) => r && r.ts && r.ts.getTime() > m ? r.ts.getTime() : m, 0);
    let stormSaltDrop = lastArchivedFc > 0 ? saltHistory.recentDrop(Date.now(), autoSwgSaltAdditions(), lastArchivedFc) : undefined;
    let storm: { apply: boolean; maxExtraPct: number } | undefined;
    let stormNewEvent = false;
    let stormOutages: { from: string; to: string }[] | undefined;
    if ((cfg.stormResponseEnabled || cfg.awayActive) && cfg.autoStepEnabled) {
        storm = { apply: true, maxExtraPct: cfg.stormMaxExtraPct };
        if (stormSaltDrop) {
            let ev = stormEventStatus(state.autoSwg.stormStartedAt, state.autoSwg.stormStartPct, stormSaltDrop.pct, cfg.stormMaxDays);
            storm.apply = ev.apply;
            stormNewEvent = ev.newEvent;
        }
        // Outages (njsPC not running) from the last stormMaxDays days: a shortfall the response makes up for that long, like a dilution event.
        let since = Date.now() - cfg.stormMaxDays * 86400000;
        stormOutages = (state.autoSwg.outages || []).filter(o => o && new Date(o.to).getTime() >= since).map(o => ({ from: o.from, to: o.to }));
    }
    // The active model (SwgAssistEstimator.ts): asked once the calculation knows the newest FC test. The bench reads the tests from the PoolMath archive,
    // so when the archive does not have that test yet it is brought up to date first (a top-up, shared with any already running).
    const estimator = cfg.activeModel ? makeEstimator([cfg.activeModel, cfg.backupModel], triggerAt, {
        newestArchivedFc: () => archivedFcReadings().reduce((m, x) => Math.max(m, x.ts.getTime()), -Infinity),
        refreshArchive: sys.poolMath.shareCode ? () => requestPoolMathRefresh() : undefined,
        warn: msg => logger.warn(msg)
    }) : undefined;
    // The shadow model, asked the same way (fitted now, from the newest test) so its record is of this check (2026-12-08: read from the line the last
    // check drew, it was 8 to 12 hours old at every scheduled check and fell back each time). Its numbers are only recorded; they set nothing.
    const shadowModel = cfg.shadowModel;
    const shadowEstimator = shadowModel ? (() => {
        const ask = makeEstimator([shadowModel], triggerAt, {
            newestArchivedFc: () => archivedFcReadings().reduce((m, x) => Math.max(m, x.ts.getTime()), -Infinity),
            refreshArchive: sys.poolMath.shareCode ? () => requestPoolMathRefresh() : undefined,
            warn: msg => logger.warn(msg)
        });
        return async (b: BuiltInNumbers): Promise<ShadowFetch> => {
            const c = await ask(b);
            return c.input ? { model: shadowModel, input: c.input } : { model: shadowModel, fallback: c.skipped.map(x => x.reason).join('; ') || 'it gave no estimate' };
        };
    })() : undefined;
    let result = await computeRecommendation(Object.assign(autoSwgProjectionParams(cfg, { swgStartTime: swgStartTime, swgStopTime: swgStopTime }, sunTimes), {
        shadowEstimator: shadowEstimator,
        estimator: estimator,
        away: autoSwgAwayParams(cfg),
        band: autoSwgBandParams(cfg),
        inFlight: inFlight,
        saltDrop: saltDrop,
        stormSaltDrop: stormSaltDrop,
        stormSaltSince: lastArchivedFc > 0 ? new Date(lastArchivedFc).toISOString() : undefined,
        storm: storm,
        outages: stormOutages,
    }), undefined, toLocalSwgEntries(readAutoSwgHistory()), refreshAutoSwgArchiveFromPage);
    // Away protection ends by itself when an FC reading logged in PoolMath after it was turned on shows up: the test you take when you are back, or any test
    // while you are away. Everything it was holding back (Auto-Apply and the rest) acts again from here, on a fresh reading.
    // When ending Away protection put the Target FC back, this calculation was made against the vacation target: do it again against the target now in force,
    // so what is shown and applied is what the restored target calls for.
    if (endAwayOnNewReading(result.mostRecentFc)) return await runAutoSwgRecommendation(mode, extraRationaleNote);
    // A Refresh works from fresh PoolMath data; if the data it read (readings, additions, SWG entries)
    // is exactly what the last apply used -- the newest FC reading is the very one it was based on,
    // and nothing was added, edited or deleted -- there is nothing new and re-running would only restate
    // the same number (or nudge it with extrapolation). Leave everything as it is. Check Now
    // ('new') always runs -- it's the explicit "start over" and also picks up config changes.
    if (mode !== 'new' && inFlight && state.autoSwg.lastAppliedFcAt && result.mostRecentFc && result.mostRecentFc.ts === state.autoSwg.lastAppliedFcAt && state.autoSwg.lastAppliedSettingsKey === autoSwgSettingsKey() && state.autoSwg.lastAppliedDataKey === result.dataKey) {
        return `No new FC reading in PoolMath since ${formatLocalDateTime(new Date(result.mostRecentFc.ts), cfg.timezone)}; nothing to refresh.`;
    }
    if (targetChangeNote) result.rationale.unshift(targetChangeNote);
    if (extraRationaleNote) result.rationale.unshift(extraRationaleNote);
    if (scheduleNote) result.rationale.unshift(scheduleNote);
    state.autoSwg.lastCheckedAt = new Date().toISOString();
    // What this specific calculation was actually aiming for -- a new target (today's
    // configured FC, with a deadline in the above/below window that applied, counted from
    // now), or, when it stayed on course, the in-flight target's original FC and the
    // exact original deadline. Either way, applyAutoSwgRecommendation() uses exactly this
    // pair rather than re-deriving anything from live config at apply time.
    state.autoSwg.pendingTargetFc = result.targetFcUsed;
    state.autoSwg.pendingTargetDate = result.targetDateUsed;
    state.autoSwg.pendingPeriodsKey = `${cfg.targetPeriodsAbove}|${cfg.targetPeriodsBelow}`;
    state.autoSwg.targetWarning = result.targetWarning;
    state.autoSwg.targetInfo = result.targetInfo;
    state.autoSwg.staleFcNote = result.staleFcNote;
    state.autoSwg.fcAnomalyNote = result.fcAnomalyNote;
    state.autoSwg.ratingNote = result.ratingNote;
    state.autoSwg.currentPct = schlor ? normalSwgPct(schlor) : result.currentPct;
    // recommendedPct is what Apply sends to the chlorinator, so it needs to be
    // the duty cycle that actually reaches targetFc within the target window -- not
    // just the one that treads water at the current level. Plain steady-state
    // "match demand" is kept as maintenancePct for context only (it's also
    // still spelled out in the rationale text below).
    state.autoSwg.recommendedPct = result.recommendedPctForTarget;
    // With the Trip Maintenance Multiplier, the flat % (maintenance x multiplier) is what Away protection holds and what a storm or outage extra steps back to.
    state.autoSwg.maintenancePct = result.awayFlat ? result.awayFlat.basePct : result.recommendedPct;
    // For choosing the Trip Maintenance Multiplier (shown in the Vacation group whether or not Away protection is on).
    if (result.awayBasis) {
        state.autoSwg.awayBurnPpmPerDay = result.awayBasis.burnPpmPerDay;
        state.autoSwg.awayMaintenancePct = result.awayBasis.maintenancePct;
        state.autoSwg.awayBasisAt = result.awayBasis.asOf;
        state.autoSwg.awaySuggestedMultiplier = result.awayBasis.suggestedMultiplier;
        state.autoSwg.awayPeakBurnPpmPerDay = result.awayBasis.peakBurnPpmPerDay;
        state.autoSwg.awayPeakBurnAt = result.awayBasis.peakAt;
    }
    state.autoSwg.avgConsumptionPpmPerDay = result.avgConsumptionPpmPerDay;
    state.autoSwg.avgConsumptionSummary = result.avgConsumptionSummary;
    state.autoSwg.avgWindowStart = result.avgWindowStart;
    state.autoSwg.avgWindowEnd = result.avgWindowEnd;
    state.autoSwg.projectedCurrentFc = result.projectedCurrentFc;
    state.autoSwg.saltNote = result.saltNote;
    if (result.stormApplied && stormSaltDrop && stormNewEvent) {
        // the first time the response acts on an event, note when and how deep the drop was, so it cannot run on for longer than stormMaxDays
        state.autoSwg.stormEventKey = stormSaltDrop.fromAt;
        state.autoSwg.stormStartedAt = new Date().toISOString();
        state.autoSwg.stormStartPct = stormSaltDrop.pct;
        logger.info(`SWG Assist: storm response acting on a ${(stormSaltDrop.pct * 100).toFixed(0)}% fall in salt since the last FC reading (${Math.round(stormSaltDrop.fromPpm)}${stormSaltDrop.addedPpm ? ` + ${Math.round(stormSaltDrop.addedPpm)} added` : ''} to ${Math.round(stormSaltDrop.toPpm)} ppm) with a stale FC reading; it may keep the SWG raised for up to ${cfg.stormMaxDays} days.`);
    }
    state.autoSwg.details = {
        inputs: result.inputs,
        swgCapacityPpmPerDay: result.swgCapacityPpmPerDay,
        swgRunHours: result.swgRunHours,
        avgWindowExtended: result.avgWindowExtended,
        mostRecentFc: result.mostRecentFc,
        settingsKey: autoSwgSettingsKey(),
        dataKey: result.dataKey,
        mostRecentCya: result.mostRecentCya,
        mostRecentSwg: result.mostRecentSwg,
        localSwgEntriesUsed: result.localSwgEntriesUsed,
        poolMathSwgEntriesReplaced: result.poolMathSwgEntriesReplaced,
        targetRefreshed: result.refreshed,
        targetStrayPpm: result.targetStrayPpm,
        targetThresholdPpm: result.targetThresholdPpm,
        targetDateExtended: result.targetDateExtended,
        projectedFcRange: result.projectedFcRange,
        stormApplied: result.stormApplied,
        stormLossPpm: result.stormLossPpm,
        projectedFcBeforeStorm: result.projectedFcBeforeStorm,
        bandMode: result.bandMode,
        bandCoasting: result.bandCoasting,
        bandReachAt: result.bandReachAt,
        bandStaleAt: result.bandStaleAt,
        bandStepAt: result.bandStepAt,
        targetMarginPpm: result.targetMarginPpm,
        burnTempNote: result.burnTempNote,
        runHoursInPeriod: result.runHoursInPeriod,
        periodDayEquivalents: result.periodDayEquivalents,
        troughAddPpm: result.troughAddPpm,
        shadow: result.shadow,
        control: result.control,
        belief: result.belief,
        generation: result.generation,
    };
    recordShadow(result.shadow);
    // Check Now still calculates and shows while super chlorinate is on; nothing is applied until it ends.
    if (autoSwgSuperChlorOn()) result.rationale.unshift(`NOTE: ${SUPER_CHLOR_HOLD_NOTE}`);
    updateAutoSwgSuperChlorHold();
    state.autoSwg.rationale = result.rationale;
    state.autoSwg.error = undefined;
    state.autoSwg.pending = true;
    state.autoSwg.emitEquipmentChange();
    updateAutoSwgProjection();
    return undefined;
}

// The projected FC points for the Water panel's FC line (see AutoSwgProjection.ts): brought up to date in the background after a calculation and after an
// apply. It reads no PoolMath page of its own and cannot fail either of them.
// Everything the burn and the projected FC are worked out from: the settings, the run window and the sunrise and sunset. One place for the live check and
// for the bench's copy of the calculation (swgAssistProjector), so the copy gets every input the live check does.
// The belief mode and output factor, given only when they are not the defaults, so a check with the defaults has exactly the inputs it had before.
function autoSwgBeliefParams(cfg: typeof sys.autoSwg): Partial<AutoSwgParams> {
    const p: Partial<AutoSwgParams> = {};
    if (cfg.beliefMode !== 'hedges') p.beliefMode = cfg.beliefMode;
    if (cfg.outputFactor !== 1) p.outputFactor = cfg.outputFactor;
    return p;
}
function autoSwgProjectionParams(cfg: typeof sys.autoSwg, win: { swgStartTime: string; swgStopTime: string } = resolveAutoSwgRunWindow(cfg), sunTimes: { sunrise?: string; sunset?: string } = autoSwgSunTimes(cfg.timezone)): AutoSwgParams {
    return {
        shareCode: cfg.shareCode,
        poolName: cfg.poolName || undefined,
        gallons: cfg.gallons,
        swgLbsPerDay: cfg.swgLbsPerDay,
        swgStartTime: win.swgStartTime,
        swgStopTime: win.swgStopTime,
        timezone: cfg.timezone,
        windowDays: cfg.windowDays,
        targetFc: cfg.effectiveTargetFc,
        targetPeriodsAbove: cfg.targetPeriodsAbove,
        targetPeriodsBelow: cfg.targetPeriodsBelow,
        sunriseTime: sunTimes.sunrise,
        sunsetTime: sunTimes.sunset,
        daytimeSharePct: cfg.daytimeLossSharePct,
        nightBurnRatio: cfg.nightBurnRatio,
        creditChlorineAdditions: cfg.creditChlorineAdditions,
        fcAnomalyTolerancePpm: cfg.fcAnomalyTolerancePpm,
        projectionWeight: cfg.projectionWeight,
        projectionTaperStartDays: cfg.projectionTaperStartDays,
        projectionTaperEndDays: cfg.projectionTaperEndDays,
        overshootPpmPerDay: cfg.overshootPpmPerDay,
        troughFloor: cfg.protectOvernightLow,
        burnTempAdjust: cfg.burnTempAdjust,
        chlorCycle: autoSwgChlorCycle(cfg),
        ...autoSwgBeliefParams(cfg),
    };
}

// SWG Assist's own burn and projected FC at any past moment, for the bench's copy of the calculation (model a): the calculation itself, with the settings,
// run window and data of a live check (the PoolMath archive, the cached page, SWG Assist's own % changes, the power log, super chlorinate), as of asOf,
// knowing only the FC tests logged by dataAsOf when it is given. One snapshot of the data per projector; undefined when the calculation cannot be made then.
export interface SwgAssistProjection { fc: number; burn: number; weight: number; reading: { t: number; fc: number }; }
export function swgAssistProjector(): (asOf: number, dataAsOf?: number) => Promise<SwgAssistProjection | undefined> {
    const params = autoSwgProjectionParams(sys.autoSwg);
    const html = cachedPageHtml(24 * 3600000) || '<html><body></body></html>';
    const local = toLocalSwgEntries(readAutoSwgHistory());
    const archive = { fc: archivedFcReadings(), swg: archivedSwgEvents(), cya: archivedCyaReadings(), chlorine: archivedChlorineAdditions(), temp: archivedWaterTemps() };
    return async (asOf: number, dataAsOf?: number) => {
        try {
            const r = await computeRecommendation(Object.assign({}, params, { asOf: new Date(asOf), dataAsOf: typeof dataAsOf === 'number' ? new Date(dataAsOf) : undefined }), html, local, undefined, archive);
            const t = r.mostRecentFc ? new Date(r.mostRecentFc.ts).getTime() : NaN;
            if (!isFinite(t)) return undefined;
            return { fc: r.projectedCurrentFc, burn: r.avgConsumptionPpmPerDay, weight: r.projectionWeight, reading: { t: t, fc: r.mostRecentFc.value } };
        }
        catch (err) { return undefined; }
    };
}
setPoolAssistSources({ swgAssistProjector: swgAssistProjector });
// SWG Assist's cleaned tests as known at asOf, for the plugin (host API 1.3 shared.cleanTests): the calculation's own cleaning step with the settings
// and data of a live check, read at the call. undefined when it cannot be made (no tests or no SWG record yet).
export async function swgAssistCleanTests(asOf: number): Promise<CleanTest[] | undefined> {
    try {
        const params = Object.assign(autoSwgProjectionParams(sys.autoSwg), { asOf: new Date(asOf) });
        const html = cachedPageHtml(24 * 3600000) || '<html><body></body></html>';
        const archive = { fc: archivedFcReadings(), swg: archivedSwgEvents(), cya: archivedCyaReadings(), chlorine: archivedChlorineAdditions(), temp: archivedWaterTemps() };
        return await cleanTestSetAsOf(params, html, toLocalSwgEntries(readAutoSwgHistory()), archive);
    }
    catch (err) { return undefined; }
}
setPoolAssistSources({ cleanTests: swgAssistCleanTests });

function updateAutoSwgProjection() {
    void updateProjectionPoints({ shareCode: sys.autoSwg.shareCode, poolName: sys.autoSwg.poolName, chlorCycle: autoSwgChlorCycle(sys.autoSwg) });
}

// The calculation's inputs include the PoolMath share code and pool name. Keep them out of the history records so
// an export of the history can be shared.
function withoutPrivateInputs(inputs: any): any {
    if (!inputs) return inputs;
    const copy = Object.assign({}, inputs);
    delete copy.shareCode;
    delete copy.poolName;
    return copy;
}

// Applies the currently pending SWG Assist recommendation to the chlorinator -- shared by
// the manual /apply route (isAutoApply=false, a human just reviewed the number on screen)
// and fully-automatic mode's unattended apply (isAutoApply=true, nobody reviewed it, so
// the magnitude gets checked against autoApplyWarnThresholdPct and flagged for the
// dashboard if it's large). `pctOverride` lets a manual apply send a value other than the
// plain recommendation; the automatic path never overrides it.
async function applyAutoSwgRecommendation(isAutoApply: boolean, pctOverride?: number, trigger?: AutoSwgApplyTrigger): Promise<ChlorinatorState> {
    if (!state.autoSwg.pending) throw new ServiceParameterError('There is no pending SWG Assist recommendation to apply. Run /state/autoSwg/recommend first.', 'autoSwg', 'pending', state.autoSwg.pending);
    if (sys.autoSwg.chlorinatorId < 0) throw new ServiceParameterError('SWG Assist is not configured with a target chlorinatorId.', 'autoSwg', 'chlorinatorId', sys.autoSwg.chlorinatorId);
    let pct = typeof pctOverride !== 'undefined' ? pctOverride : state.autoSwg.recommendedPct;
    // Nothing is applied while super chlorinate is on: an automatic apply (the automatic check, Auto-Apply, Away) is held and made up after the run; one you
    // ask for is refused with the reason.
    if (autoSwgSuperChlorOn()) {
        if (!isAutoApply) throw new ServiceParameterError(SUPER_CHLOR_APPLY_REFUSED, 'autoSwg', 'superChlor', true);
        holdForSuperChlor(trigger === 'automatic-check' ? 'the automatic check' : 'Auto-Apply', pct, trigger);
        return state.chlorinators.getItemById(sys.autoSwg.chlorinatorId, false);
    }
    let previousAppliedPct = state.autoSwg.lastAppliedPct;
    let previousTargetDate = state.autoSwg.lastAppliedTargetDate;
    autoSwgApplyInFlight = { pct: pct, at: Date.now() };
    let schlor: ChlorinatorState;
    try { schlor = await sys.board.chlorinator.setChlorAsync({ id: sys.autoSwg.chlorinatorId, poolSetpoint: pct }); }
    catch (err) { autoSwgApplyInFlight = undefined; throw err; }
    state.autoSwg.lastAppliedAt = new Date().toISOString();
    state.autoSwg.lastAppliedPct = pct;
    // Snapshot the explanation behind THIS calculation now, since `rationale` gets
    // overwritten by the next Check Now even if that one is never applied -- this is
    // what stays available as "the text behind what's actually running right now".
    state.autoSwg.lastAppliedRationale = state.autoSwg.rationale;
    // Use whatever target this specific calculation actually aimed for (set by
    // runAutoSwgRecommendation) rather than re-deriving one from live config here -- a
    // refine's whole point is to preserve the ORIGINAL target FC/date, and re-deriving from
    // today's live config would silently reset it back to "the target window from right now"
    // on every apply, undermining that. If something applied without ever going through
    // runAutoSwgRecommendation (shouldn't normally happen, since /apply requires
    // state.autoSwg.pending, which only that function sets) there's no date to record, and
    // none is invented -- so no refine is offered and no step is scheduled off it.
    state.autoSwg.bandCoasting = sys.autoSwg.bandActive && !!(state.autoSwg.details && state.autoSwg.details.bandCoasting);
    // What range control did in THIS calculation, kept with the applied % for the status line under "SWG Assist applied ..." (a later Check Now does not change it).
    const appliedBand = sys.autoSwg.bandActive && state.autoSwg.details && state.autoSwg.details.bandMode ? state.autoSwg.details : undefined;
    state.autoSwg.lastAppliedBandMode = appliedBand ? appliedBand.bandMode : undefined;
    state.autoSwg.lastAppliedProjectedFc = appliedBand ? state.autoSwg.projectedCurrentFc : undefined;
    state.autoSwg.lastAppliedAvgConsumption = appliedBand ? state.autoSwg.avgConsumptionPpmPerDay : undefined;
    state.autoSwg.lastAppliedBandReachAt = appliedBand ? appliedBand.bandReachAt : undefined;
    state.autoSwg.lastAppliedBandStaleAt = appliedBand ? appliedBand.bandStaleAt : undefined;
    state.autoSwg.lastAppliedTargetFc = typeof state.autoSwg.pendingTargetFc === 'number' ? state.autoSwg.pendingTargetFc : sys.autoSwg.effectiveTargetFc;
    state.autoSwg.lastAppliedTargetDate = state.autoSwg.pendingTargetDate;
    state.autoSwg.lastAppliedPeriodsKey = state.autoSwg.pendingPeriodsKey;
    state.autoSwg.lastAppliedTargetWarning = state.autoSwg.targetWarning;
    state.autoSwg.lastAppliedTargetInfo = state.autoSwg.targetInfo;
    state.autoSwg.lastAppliedStaleFcNote = state.autoSwg.staleFcNote;
    state.autoSwg.lastAppliedFcAnomalyNote = state.autoSwg.fcAnomalyNote;
    state.autoSwg.lastAppliedRatingNote = state.autoSwg.ratingNote;
    state.autoSwg.lastAppliedDataKey = state.autoSwg.details ? state.autoSwg.details.dataKey : undefined;
    // Which FC reading this apply was based on, so a later Refresh can tell whether
    // PoolMath has anything newer (see the skip in runAutoSwgRecommendation).
    let appliedFc = state.autoSwg.details ? state.autoSwg.details.mostRecentFc : undefined;
    state.autoSwg.lastAppliedFcAt = appliedFc ? appliedFc.ts : undefined;
    state.autoSwg.lastAppliedSettingsKey = state.autoSwg.details ? state.autoSwg.details.settingsKey : undefined;
    // A button you pressed (Check Now, Refresh, Refresh and Apply) is your own action, so it never raises the red banner, whatever the size of the change;
    // the banner is for what nobody asked for at that moment: the periodic automatic check.
    const awayToggle = autoSwgAwayToggle && Date.now() - autoSwgAwayToggle.at < 5 * 60 * 1000 ? autoSwgAwayToggle : undefined;
    let userStarted = trigger === 'check-now' || trigger === 'refine' || trigger === 'refresh-and-apply' || (trigger === 'automatic-check' && !!awayToggle);
    // Applying a result you asked for (Refresh and Apply, Check Now and Apply, or Apply after reviewing it) settles the notice that njsPC was not running: this
    // calculation already counts the outage, and you have looked at the dashboard. An unattended automatic check does not.
    if (!isAutoApply || trigger === 'check-now' || trigger === 'refine' || trigger === 'refresh-and-apply') dismissAutoSwgOutages();
    if (awayToggle) {
        state.autoSwg.awayChangeNote = `Away protection ${awayToggle.on ? 'was turned on' : 'ended'}: the SWG % ${typeof previousAppliedPct === 'number' && previousAppliedPct !== pct ? `changed from ${previousAppliedPct}% to ${pct}%` : `stays at ${pct}%`}${awayToggle.on ? ' (it is never below the maintenance % while Away protection is on)' : ''}.`;
        autoSwgAwayToggle = undefined;
    }
    else {
        state.autoSwg.awayChangeNote = undefined;
        // Any apply after the one that followed turning Away protection off settles it: the notes about its end have done their job.
        if (!sys.autoSwg.awayActive && sys.autoSwg.awayEndedNote) sys.autoSwg.clearAwayEnded();
    }
    if (isAutoApply && userStarted) state.autoSwg.lastAutoApplyLargeChange = false;
    else if (isAutoApply) {
        let threshold = sys.autoSwg.autoApplyWarnThresholdPct;
        let movedBy = typeof previousAppliedPct === 'number' ? Math.abs(pct - previousAppliedPct) : undefined;
        state.autoSwg.lastAutoApplyLargeChange = typeof movedBy === 'number' && typeof threshold === 'number' && movedBy >= threshold;
        state.autoSwg.lastAutoApplyPreviousPct = previousAppliedPct;
        state.autoSwg.lastAutoApplyThresholdPct = threshold;
        if (state.autoSwg.lastAutoApplyLargeChange) logger.warn(`SWG Assist: automatically applied a ${movedBy.toFixed(1)}-point change (to ${pct}%), at or above the ${threshold}-point warning threshold.`);
    }
    else state.autoSwg.lastAutoApplyLargeChange = false; // a human reviewed this one
    // If the applied % differs from maintenance (catching up from below, or backing
    // off toward it from above), schedule a step to maintenance once the target
    // period elapses -- runAutoSwgStep() figures out the direction when it runs.
    // The step should fire at exactly the target date this apply is aiming for -- reuse
    // lastAppliedTargetDate (just set above, either preserved from a refine or freshly
    // computed from live config) rather than independently recomputing "the target window
    // from right now" here, which would silently restart the countdown using whatever
    // days happen to be configured NOW -- e.g. if they were edited in Settings after
    // the original apply/refine chain started.
    let maintenancePct = state.autoSwg.maintenancePct;
    let stepAtMs = state.autoSwg.lastAppliedTargetDate ? new Date(state.autoSwg.lastAppliedTargetDate).getTime() : NaN;
    // Range control holding 0% above the range: the step waits for the projection (the active model's, else the built-in) to fall to the top of the range, at the
    // latest when the hold ends anyway (AutoSwgService bandStepAt), not for the point target's deadline a run period away.
    if (appliedBand && appliedBand.bandMode === 'coast' && appliedBand.bandStepAt) {
        const t = new Date(appliedBand.bandStepAt).getTime();
        if (!isNaN(t)) stepAtMs = Math.max(t, Date.now() + 60000);
    }
    if (sys.autoSwg.autoStepEnabled && typeof maintenancePct === 'number' && pct !== maintenancePct && !isNaN(stepAtMs) && stepAtMs > Date.now()) {
        state.autoSwg.stepAt = autoSwgStepTime(new Date(stepAtMs)).toISOString();
        state.autoSwg.stepPct = maintenancePct;
        armAutoSwgStep();
    }
    else clearAutoSwgStep();
    // Log the inputs and outputs behind this change. The setpoint is already
    // on the chlorinator, so a logging failure must not fail the request.
    try {
        let details = state.autoSwg.details || {};
        let capacity: number = details.swgCapacityPpmPerDay;
        // Note when the run window differs from the previous apply's (a schedule edit, or changed sunrise/sunset offsets), to the
        // nearest 10 minutes, so schedule experiments can be lined up with the readings.
        let runWindowChange: { from: string; to: string } | undefined;
        try {
            const cur: any = details.inputs || {};
            const prevRec: any = readAutoSwgHistory().filter(r => r.source === 'auto' && r.inputs && r.inputs.swgStartTime && r.inputs.swgStopTime).pop();
            if (prevRec && cur.swgStartTime && cur.swgStopTime
                && (windowKeyTime(prevRec.inputs.swgStartTime) !== windowKeyTime(cur.swgStartTime) || windowKeyTime(prevRec.inputs.swgStopTime) !== windowKeyTime(cur.swgStopTime)))
                runWindowChange = { from: `${prevRec.inputs.swgStartTime}-${prevRec.inputs.swgStopTime}`, to: `${cur.swgStartTime}-${cur.swgStopTime}` };
        } catch (err) { /* only a note; never let it affect the apply */ }
        let stateSnapshot = Object.assign({}, state.autoSwg.get(true));
        delete stateSnapshot.details;
        let calcOutputs = Object.assign({}, details);
        delete calcOutputs.inputs; // recorded separately as `inputs`
        let outputs = Object.assign(stateSnapshot, calcOutputs);
        recordAutoSwgChange({
            source: 'auto',
            trigger: trigger || (isAutoApply ? undefined : 'reviewed'),
            algorithm: AUTO_SWG_ALGORITHM_VERSION,
            drivenBy: details.control && details.control.model ? details.control.model : undefined,
            targetOutcome: details.targetRefreshed ? 'kept' : (details.targetDateExtended ? 'new-extended' : 'new'),
            targetStrayPpm: details.targetStrayPpm,
            targetThresholdPpm: details.targetThresholdPpm,
            runWindowChange: runWindowChange,
            targetFc: state.autoSwg.lastAppliedTargetFc,
            targetDate: state.autoSwg.lastAppliedTargetDate ? new Date(state.autoSwg.lastAppliedTargetDate).toISOString() : undefined,
            previousTargetDate: previousTargetDate ? new Date(previousTargetDate).toISOString() : undefined,
            appliedAt: state.autoSwg.lastAppliedAt,
            appliedPct: pct,
            recommendedPct: state.autoSwg.recommendedPct,
            previousPct: typeof previousAppliedPct === 'number' ? previousAppliedPct : state.autoSwg.currentPct,
            ppmPerDay: typeof capacity === 'number' ? Math.round(capacity * pct) / 100 : undefined,
            hrs: details.swgRunHours,
            inputs: withoutPrivateInputs(details.inputs),
            outputs: outputs,
        });
        updateAutoSwgProjection();
    }
    catch (err) { logger.error(`SWG Assist: applied ${pct}% but could not write the history log: ${err.message}`); }
    state.autoSwg.pending = false;
    state.autoSwg.emitEquipmentChange();
    return schlor;
}

const AUTO_SWG_AUTO_CHECK_MIN_DELAY_MS = 5 * 60 * 1000; // never fire sooner than 5 min after being (re)armed
// How soon the first check runs after Away protection starts or ends (Config.ts uses the same 3 s when it is checked or unchecked).
const AUTO_SWG_AWAY_TOGGLE_CHECK_MS = 3 * 1000;
let autoSwgLastAutoCheckAttemptAt = 0;   // when an automatic check last started in this process (a failed attempt is not made up again until the next check time)
let autoSwgAutoCheckTimer: NodeJS.Timeout | undefined;

function clearAutoSwgAutoCheck() {
    if (autoSwgAutoCheckTimer) clearTimeout(autoSwgAutoCheckTimer);
    autoSwgAutoCheckTimer = undefined;
}

// Arms (or re-arms) the periodic PoolMath check + apply cycle. Only actually schedules
// anything while BOTH autoCheckEnabled and autoApplyEnabled are on -- autoCheckEnabled by
// itself would just overwrite whatever unapplied preview the user is looking at on the
// calculation screen with nobody there to act on it, and autoApplyEnabled by itself (no
// periodic timer) is a valid, supported standalone mode handled separately -- see
// applyIfAutoApplyEnabled(), called after every manual Check Now/Refresh & Adjust too.
// Called at startup and again whenever SWG Assist config is saved, so toggling either flag on
// takes effect immediately rather than needing a restart.
export function armAutoSwgAutoCheck(minDelayMs: number = 0, firstRunMs?: number) {
    clearAutoSwgAutoCheck();
    updateAutoSwgPoolMathFeeder();
    let cfg = sys.autoSwg;
    let wasDue = state.autoSwg.nextAutoCheckAt;
    state.autoSwg.nextAutoCheckAt = undefined;
    state.autoSwg.awayStatus = cfg.awayStatus;
    state.autoSwg.awayStartedAt = cfg.awayActive ? cfg.awayStartedAt : undefined;
    state.autoSwg.awayTargetFc = cfg.awayTargetFc;
    state.autoSwg.controlMode = cfg.controlMode;
    state.autoSwg.fcLow = cfg.fcLow;
    state.autoSwg.fcHigh = cfg.fcHigh;
    // The periodic check runs for the automatic mode's Auto-Apply and automatic check, or while Away protection is on.
    if (!cfg.enabled || !((cfg.autoCheckEnabled && cfg.autoApplyEnabled) || cfg.awayActive) || !cfg.shareCode || cfg.chlorinatorId < 0) {
        if (wasDue) state.autoSwg.emitEquipmentChange();
        return;
    }
    let hours = typeof cfg.autoCheckHours === 'number' && cfg.autoCheckHours > 0 ? cfg.autoCheckHours : 12;
    let floorMs = Math.max(minDelayMs, AUTO_SWG_AUTO_CHECK_MIN_DELAY_MS);
    let delay = Math.max(hours * 3600000, floorMs);
    // Pinned to the clock when a start time is set (and the interval is under a day):
    // every `hours` from that time of day, so restarts and settings saves don't shift it.
    if (cfg.autoCheckStartTime && hours < 24) {
        try {
            delay = nextScheduledCheck(new Date(), cfg.autoCheckStartTime, hours, cfg.timezone, floorMs).getTime() - Date.now();
            // A check time that passed while njsPC was not running, with no check or attempt since, is made up once, shortly after start (a failed attempt counts, so a
            // PoolMath outage is not retried every few minutes).
            if (missedScheduledCheck(new Date(), latestCheckMs(state.autoSwg.lastCheckedAt, autoSwgLastAutoCheckAttemptAt), cfg.autoCheckStartTime, hours, cfg.timezone)) {
                delay = floorMs;
                logger.info('SWG Assist: a scheduled automatic check was missed while njsPC was not running; making it up shortly.');
            }
        }
        catch (err) { logger.warn(`SWG Assist: ignoring unusable automatic check start time '${cfg.autoCheckStartTime}' (${err.message}); counting ${hours}h from now instead.`); }
    }
    // Turning Away protection on starts its first check soon, so the target you just set takes effect (within its limits) rather than a day later.
    if (typeof firstRunMs === 'number') delay = firstRunMs;
    state.autoSwg.nextAutoCheckAt = new Date(Date.now() + delay).toISOString();
    logger.info(`SWG Assist: next automatic check at ${formatLocalDateTime(new Date(state.autoSwg.nextAutoCheckAt), cfg.timezone)} ${cfg.timezone}.`);
    state.autoSwg.emitEquipmentChange();
    autoSwgAutoCheckTimer = setTimeout(() => { runAutoSwgAutoCheck().catch(err => logger.error(`SWG Assist: automatic check failed: ${err.message}`)); }, delay);
}

// After a manual Check Now/Refresh & Adjust produces a fresh pending recommendation, apply
// it immediately with no further confirmation if AutoSwg.autoApplyEnabled is on -- this is
// what lets auto-apply be used standalone (manual-trigger only), independent of whether the
// periodic autoCheckEnabled timer is running at all.
async function applyIfAutoApplyEnabled(skipped?: string, trigger?: AutoSwgApplyTrigger): Promise<void> {
    if (!skipped && sys.autoSwg.autoApplyEnabled) await applyAutoSwgRecommendation(true, undefined, trigger);
    // A PoolMath read is also when auto tune looks at whether enough new FC readings have arrived (not waited for).
    runAutoSwgAutoTune().catch(err => logger.error(`SWG Assist: auto tune failed: ${err.message}`));
}

// The calculation state plus, when a Refresh was skipped for want of a new FC reading,
// that message (response-only -- nothing about a skip is persisted).
function autoSwgResponse(skipped?: string) {
    let data = state.autoSwg.get(true);
    return skipped ? Object.assign({}, data, { skipped: skipped }) : data;
}

// Called with what each read of the PoolMath share page found. The page is no longer written into the archive: the logging layer's own refresh
// (PoolMathSync.ts, every 45 minutes by PoolMath log id) keeps the archive exact, including edits and deletions, and the page's rounded display values
// must not replace its exact ones. A calculation still uses the page for its newest entries (they win over the archive's for the period the page
// covers), and a read of the page asks for a refresh now, so the archive catches up too; the read is coalesced and rate-limited there, and not waited for.
function refreshAutoSwgArchiveFromPage(page: PageReadings) {
    if (!page.coverageStart || !sys.poolMath.shareCode) return;
    requestPoolMathRefresh().catch(err => logger.warn(`SWG Assist: could not ask for a PoolMath refresh: ${err.message}`));
}

// The PoolMath archive as the reports use it, alongside what the share page lists (empty until the archive has
// been pulled for this share code, in which case the reports see the page alone).
function autoSwgArchiveForReports() {
    return { fc: archivedFcReadings(), swg: archivedSwgEvents(), cya: archivedCyaReadings(), chlorine: archivedChlorineAdditions(), temp: archivedWaterTemps() };
}

// The inputs the reports (projection accuracy, what-if sweep, tune) give the calculation: the same ones a normal
// calculation uses (see runAutoSwgRecommendation), from the saved settings.
function autoSwgReportParams(cfg: typeof sys.autoSwg): AutoSwgParams {
    let { swgStartTime, swgStopTime } = resolveAutoSwgRunWindow(cfg);
    let sunTimes = autoSwgSunTimes(cfg.timezone);
    return {
        shareCode: cfg.shareCode,
        poolName: cfg.poolName || undefined,
        gallons: cfg.gallons,
        swgLbsPerDay: cfg.swgLbsPerDay,
        swgStartTime: swgStartTime,
        swgStopTime: swgStopTime,
        timezone: cfg.timezone,
        windowDays: cfg.windowDays,
        targetFc: cfg.effectiveTargetFc,
        targetPeriodsAbove: cfg.targetPeriodsAbove,
        targetPeriodsBelow: cfg.targetPeriodsBelow,
        away: autoSwgAwayParams(cfg),
        band: autoSwgBandParams(cfg),
        sunriseTime: sunTimes.sunrise,
        sunsetTime: sunTimes.sunset,
        daytimeSharePct: cfg.daytimeLossSharePct,
        nightBurnRatio: cfg.nightBurnRatio,
        creditChlorineAdditions: cfg.creditChlorineAdditions,
        fcAnomalyTolerancePpm: cfg.fcAnomalyTolerancePpm,
        projectionWeight: cfg.projectionWeight,
        projectionTaperStartDays: cfg.projectionTaperStartDays,
        projectionTaperEndDays: cfg.projectionTaperEndDays,
        overshootPpmPerDay: cfg.overshootPpmPerDay,
        troughFloor: cfg.protectOvernightLow,
        burnTempAdjust: cfg.burnTempAdjust,
        chlorCycle: autoSwgChlorCycle(cfg),
        ...autoSwgBeliefParams(cfg),
    };
}

// Whether another Tune is worth it yet (see the /state/autoSwg/tune/status route), from what is stored locally.
function autoSwgTuneStatus(cfg: typeof sys.autoSwg) {
    let ms = (v: string) => v ? new Date(v).getTime() : NaN;
    let ref = Math.max(isNaN(ms(cfg.lastTuneAt)) ? -Infinity : ms(cfg.lastTuneAt), isNaN(ms(cfg.lastTuneAppliedAt)) ? -Infinity : ms(cfg.lastTuneAppliedAt));
    let manual = isFinite(ref) && !isNaN(ms(cfg.tuningChangedAt)) && ms(cfg.tuningChangedAt) > ref + 60000;
    let since: number | undefined;
    if (isFinite(ref) && cfg.shareCode && isPoolMathArchiveCurrent(cfg.shareCode, cfg.poolName || undefined)) since = archivedFcReadings().filter(r => r.ts.getTime() > ref).length;
    return { lastTuneAt: cfg.lastTuneAt, lastTuneAppliedAt: cfg.lastTuneAppliedAt, tuningChangedAt: cfg.tuningChangedAt, manualChangeSinceTune: manual, readingsSinceTune: since, needed: cfg.autoTuneAfterFcReadings > 0 ? cfg.autoTuneAfterFcReadings : 10 };
}

// Writes one Tune run to the Tune history and stamps when it ran. `by` is who ran it: the Tune button, or auto tune.
function recordAutoSwgTuneRun(cfg: typeof sys.autoSwg, tune: TuneResult, status: ReturnType<typeof autoSwgTuneStatus>, by: 'manual' | 'auto') {
    cfg.lastTuneAt = new Date().toISOString();
    try {
        appendTuneHistory({
            ts: cfg.lastTuneAt,
            by: by,
            settings: { windowDays: cfg.windowDays, daytimeLossSharePct: cfg.daytimeLossSharePct, nightBurnRatio: cfg.nightBurnRatio, creditChlorineAdditions: cfg.creditChlorineAdditions, fcAnomalyTolerancePpm: cfg.fcAnomalyTolerancePpm, projectionWeight: cfg.projectionWeight, projectionTaperStartDays: cfg.projectionTaperStartDays, projectionTaperEndDays: cfg.projectionTaperEndDays, burnTempAdjust: cfg.burnTempAdjust },
            readings: tune.readings, history: tune.history, meanAbsError: tune.meanAbsError, unchangedMae: tune.unchangedMae, skill: tune.skill,
            status: tune.status,
            recommendation: tune.recommendation ? { kind: tune.recommendation.kind, label: tune.recommendation.label, settings: tune.recommendation.settings, expectedMae: tune.recommendation.expectedMae, change: tune.recommendation.change, low: tune.recommendation.low, high: tune.recommendation.high } : undefined,
            manualChangeSinceLastTune: status.manualChangeSinceTune, readingsSinceLastTune: status.readingsSinceTune,
        });
    }
    catch (err) { logger.warn(`SWG Assist: could not record the Tune run: ${err.message}`); }
}

// One Tune at a time, shared by the Tune button and auto tune (see AutoSwgTuneRun.ts): a request while one runs gets that run's result, and the
// run is recorded once, by whoever started it, even if the browser that asked has gone. `statusBefore` is the Tune status as it stood before the
// run (auto tune works it out first); without it, it is read when the run ends, before the run is recorded.
const autoSwgTuneRun = new SingleFlightTune<TuneResult>();
function startAutoSwgTune(by: TuneRunBy, statusBefore?: ReturnType<typeof autoSwgTuneStatus>) {
    return autoSwgTuneRun.join(by, async (progress) => {
        let cfg = sys.autoSwg;
        let tune: TuneResult;
        // whatever the calculations cached for this run is let go when it ends, also on an error, so a Tune leaves nothing behind in memory
        try { tune = await buildTune(autoSwgReportParams(cfg), { lookbackDays: 365, localSwgEntries: toLocalSwgEntries(readAutoSwgHistory()), historyRecords: readAutoSwgHistory(), tuningChangedAt: cfg.tuningChangedAt, archive: autoSwgArchiveForReports(), onProgress: progress }); }
        finally { releaseCalculationCaches(); }
        recordAutoSwgTuneRun(cfg, tune, statusBefore || autoSwgTuneStatus(cfg), by);
        return tune;
    });
}

// Auto tune (the automatic mode): after a PoolMath read (an automatic check, or a Check Now), if enough new FC readings have arrived since the
// last Tune, run Tune. What it recommends is applied only when Auto tune apply is on and every guard passes (see AutoSwgAutoTune.ts);
// otherwise the recommendation is kept in the Tune history, with the reasons it was held, and a note is shown on the SWG Assist page.
let autoSwgAutoTuneRunning = false;
async function runAutoSwgAutoTune(): Promise<void> {
    let cfg = sys.autoSwg;
    if (autoSwgAutoTuneRunning || autoSwgTuneRun.running || !cfg.enabled || !cfg.autoTuneEnabled || !cfg.shareCode) return;
    let status = autoSwgTuneStatus(cfg);
    if (typeof status.readingsSinceTune !== 'number' || status.readingsSinceTune < status.needed) return;
    autoSwgAutoTuneRunning = true;
    let note = '';
    try {
        let run = startAutoSwgTune('auto', status);
        if (!run.started) return;   // a Tune is already running (checked above; nothing has been awaited since, so this does not happen)
        let tune = await run.promise;
        let at = cfg.lastTuneAt;
        let rec = tune.recommendation;
        if (tune.status === 'insufficient') note = `Auto tune: too few FC readings could be scored yet (${tune.readings}).`;
        else if (tune.status !== 'recommend' || !rec) note = `Auto tune: your settings look good (${tune.readings} readings scored).`;
        else {
            let what = `${rec.label} (expected change ${rec.change.toFixed(2)} ppm in mean error, range ${rec.low.toFixed(2)} to ${rec.high.toFixed(2)})`;
            if (!cfg.autoTuneApplyEnabled) note = `Auto tune recommends: ${what}. Not applied: Auto tune apply is off.`;
            else {
                let fcs = archivedFcReadings();
                let guard = evaluateAutoTuneApply(cfg, tune, { manualChangeSinceTune: status.manualChangeSinceTune, readiness: getAutoSwgReadiness(cfg, true), newestFcAt: fcs.length ? fcs[fcs.length - 1].ts : undefined });
                if (!guard.ok) {
                    note = `Auto tune recommends: ${what}. Not applied: ${guard.reasons.join('; ')}.`;
                    try { markLastTuneHeld(guard.reasons); } catch (err) { logger.warn(`SWG Assist: could not note why the Tune recommendation was held: ${err.message}`); }
                }
                else {
                    let before = snapshotAutoSwgSettings(cfg);
                    let previous: { [setting: string]: number | boolean } = {};
                    for (const k of Object.keys(rec.settings)) previous[k] = (cfg as any)[k];
                    cfg.set(rec.settings);
                    // Stamped together so the change does not read as one made by hand since the Tune.
                    cfg.tuningChangedAt = cfg.lastTuneAppliedAt = cfg.lastTuneAt = at;
                    try { logAutoSwgSettingChanges(before, snapshotAutoSwgSettings(cfg), 'auto-tune'); } catch (err) { logger.warn(`SWG Assist: could not log the auto tune change: ${err.message}`); }
                    try { markLastTuneApplied(at, 'auto', previous); } catch (err) { logger.warn(`SWG Assist: could not mark the Tune as applied: ${err.message}`); }
                    note = `Auto tune applied: ${what}. The settings it replaced: ${Object.keys(previous).map(k => `${k} = ${previous[k]}`).join(', ')}.`;
                }
            }
        }
        state.autoSwg.autoTuneAt = at;
    }
    catch (err) { note = `Auto tune could not run: ${err.message}`; logger.error(`SWG Assist: ${note}`); }
    finally { autoSwgAutoTuneRunning = false; }
    state.autoSwg.autoTuneNote = note;
    logger.info(`SWG Assist: ${note}`);
    state.autoSwg.emitEquipmentChange();
}

// The salt you logged adding in PoolMath (from the archive, see PoolMathSync.ts), in ppm of this pool.
function autoSwgSaltAdditions(): SaltAddition[] {
    try {
        let gallons = sys.autoSwg.gallons;
        return archivedSaltAdditions().map(a => ({ ts: a.ts.getTime(), ppm: saltAdditionPpm(a.pounds, gallons) }));
    }
    catch (err) { return []; }
}

// Once an hour, record the chlorinator's own salt reading (AutoSwgSaltHistory keeps it): a fall in salt is the best sign the pool was diluted by
// rain or a water change. It is local data only and changes no calculation; the timer is checked every ten minutes and the history keeps at most
// one sample an hour. Nothing is recorded when the chlorinator is not configured for SWG Assist, ignores its salt reading, or reports none.
// A summary of an Away protection period for the history, written when it ends (by itself or unchecked): how many checks ran and the lowest and
// highest % applied, the last check's projection with and without the storm and outage correction (to score against the FC test that ended it), the
// outages and the alerts seen at the checks, and the reading that ended it. The records of the checks themselves are in the history too.
export function awaySummary(startedAt: string, reading?: { value: number; ts: string }) {
    let from = new Date(startedAt).getTime();
    if (isNaN(from)) return undefined;
    let recs = readAutoSwgHistory().filter(r => r.source === 'auto' && new Date(r.appliedAt).getTime() >= from);
    let pcts = recs.map(r => r.appliedPct).filter(p => typeof p === 'number');
    let alertIds: string[] = [];
    for (const r of recs) for (const a of ((r.outputs && r.outputs.alerts) || [])) if (a && a.id && alertIds.indexOf(a.id) < 0) alertIds.push(a.id);
    let last = recs.length ? recs[recs.length - 1] : undefined;
    let o: any = last && last.outputs ? last.outputs : {};
    const swgId = assistChlorinatorId();
    return {
        startedAt: startedAt,
        endedAt: new Date().toISOString(),
        endingReading: reading,
        checks: recs.length,
        minPct: pcts.length ? Math.min(...pcts) : undefined,
        maxPct: pcts.length ? Math.max(...pcts) : undefined,
        stormChecks: recs.filter(r => r.outputs && r.outputs.stormApplied).length,
        lastCheck: last ? { at: last.appliedAt, appliedPct: last.appliedPct, recommendedPct: last.recommendedPct, maintenancePct: o.maintenancePct, projectedFc: o.projectedCurrentFc, projectedFcBeforeStorm: o.projectedFcBeforeStorm, stormLossPpm: o.stormLossPpm, projectedFcRange: o.projectedFcRange } : undefined,
        outages: (state.autoSwg.outages || []).filter(x => x && new Date(x.to).getTime() >= from).map(x => ({ from: x.from, to: x.to, minutes: x.minutes, rebooted: x.rebooted })),
        alertsSeen: alertIds,
        swgOutput: typeof swgId === 'number' ? chlorinatorLog.summary(from, Date.now(), swgId, firstChlorinatorId()) : undefined,
    };
}

// Away protection ends by itself when an FC reading logged in PoolMath after it was turned on shows up (see runAutoSwgRecommendation). Called after
// every read of PoolMath: each check and the daily top-up.
// Returns true when it ended Away protection and the target in force changed with it (so a calculation made against the vacation target is out of date).
// `checkSoon`: a read outside a check (the top-up) ended it, so nothing recalculates the % now; the next check is then started within seconds, as when
// Away protection is unchecked, instead of at the next scheduled time (the % would otherwise stay at the Away % until then). A check that ended it
// recalculates at once by itself.
function endAwayOnNewReading(reading?: { value: number; ts: string }, checkSoon: boolean = false): boolean {
    let cfg = sys.autoSwg;
    if (!cfg.awayEnabled || !cfg.awayStartedAt || !reading) return false;
    let readingAt = new Date(reading.ts).getTime(), startedAt = new Date(cfg.awayStartedAt).getTime();
    if (isNaN(readingAt) || isNaN(startedAt) || readingAt <= startedAt) return false;
    let targetRestored = false;
    let before = snapshotAutoSwgSettings(cfg);
    let summary = awaySummary(cfg.awayStartedAt, reading);
    cfg.awayEnabled = false;
    // The plan goes back to the normal Target FC; a calculation made against the vacation target is out of date when the two differ.
    let targetNote = '';
    if (cfg.awayTargetFc !== cfg.normalTargetFc) {
        targetNote = ` The target in force went back from the vacation target of ${cfg.awayTargetFc} to the ${cfg.normalTargetText}.`;
        targetRestored = true;
    }
    noteAutoSwgAwayToggled(false);   // the apply that follows is the one this explains
    cfg.noteAwayEnded(`Away protection ended by itself: a new FC reading (${reading.value} ppm, ${formatLocalDateTime(new Date(reading.ts), cfg.timezone)}) was logged in PoolMath after it was turned on. Your other settings apply again.${targetNote}`);
    try { logAutoSwgSettingChanges(before, snapshotAutoSwgSettings(cfg), 'away-ended', summary); } catch (err) { logger.warn(`SWG Assist: could not log the end of Away protection: ${err.message}`); }
    logger.info(`SWG Assist: ${cfg.awayEndedNote}`);
    state.autoSwg.awayStatus = cfg.awayStatus;
    state.autoSwg.awayStartedAt = undefined;
    armAutoSwgAutoCheck(0, checkSoon ? AUTO_SWG_AWAY_TOGGLE_CHECK_MS : undefined);
    state.autoSwg.emitEquipmentChange();
    return targetRestored;
}

// The ways the SWG can fail to hold FC that no recommendation can fix (a bad chlorinator status or no output in the run window, an automatic check that
// stopped, a step that did not happen) become alerts in the SWG Assist area of the dashboard, checked with each salt sample. See AutoSwgWatch.ts.
const autoSwgWatch = new AutoSwgWatch();
// How long none of the air, water or solar temperatures has changed. Only sensors that report to a fraction of a degree are watched: a controller that
// reports whole degrees can legitimately sit on one value for hours.
let autoSwgTempSig = '';
let autoSwgTempChangedAt = 0;
function autoSwgTempsUnchangedMs(now: number): number | undefined {
    let t = state.temps;
    let vals = [t.air, t.solar, t.waterSensor1, t.waterSensor2, t.waterSensor3, t.waterSensor4].filter(v => typeof v === 'number' && !isNaN(v));
    if (!vals.some(v => Math.abs(v - Math.round(v)) > 1e-6)) { autoSwgTempSig = ''; return undefined; }
    let sig = vals.join('|');
    if (sig !== autoSwgTempSig || !autoSwgTempChangedAt) { autoSwgTempSig = sig; autoSwgTempChangedAt = now; return 0; }
    return now - autoSwgTempChangedAt;
}
// A gap of this long since njsPC last knew it was running (found at start-up) is an outage: the pool equipment it keeps on was off for the time.
const AUTO_SWG_OUTAGE_MIN_MS = 25 * 60 * 1000;
function detectAutoSwgOutage() {
    try {
        let now = Date.now();
        let beat = state.autoSwg.heartbeatAt ? new Date(state.autoSwg.heartbeatAt).getTime() : NaN;
        if (!isNaN(beat) && now - beat >= AUTO_SWG_OUTAGE_MIN_MS && now - beat < 400 * 86400000) {
            // If the computer itself started after njsPC was last seen, it restarted (a power loss or a reboot) and not just njsPC.
            let rebooted = os.uptime() * 1000 < (now - beat) + 5 * 60 * 1000;
            let outage = { from: new Date(beat).toISOString(), to: new Date(now).toISOString(), minutes: Math.round((now - beat) / 60000), rebooted: rebooted };
            state.autoSwg.outages = (state.autoSwg.outages || []).concat([outage]).slice(-10);
            logger.warn(`SWG Assist: njsPC was not running from ${outage.from} to ${outage.to} (${outage.minutes} minutes), so the pool equipment it controls was off${rebooted ? '; the computer restarted (a power loss or a reboot)' : ''}.`);
            state.autoSwg.emitEquipmentChange();
        }
        state.autoSwg.heartbeatAt = new Date(now).toISOString();
    }
    catch (err) { logger.warn(`SWG Assist: could not check for an outage: ${err.message}`); }
}
// Whether the chlorinator should have power right now. When SWG Assist follows a schedule, that schedule's circuit is the SWG's power relay, and the
// body must be running too: the chlorinator only answers with its relay on AND the pump running (its power is wired through the pump, or it needs flow),
// so a period with the relay on and the pump off (the Pool turned off by hand) is not silence. The SWG is only powered inside its run window, and is
// silent the rest of the day by design. With no schedule to follow, fall back to the body running, as njsPC's own poll assumes.
function autoSwgChlorinatorPowered(cfg: typeof sys.autoSwg, body: number): boolean {
    try {
        if (cfg.scheduleId >= 0) {
            const sched = sys.schedules.toArray().find(s => s.id === cfg.scheduleId);
            if (sched && !sched.disabled) {
                const c: any = state.circuits.getInterfaceById(sched.circuit);
                if (c) return c.isOn === true && sys.board.bodies.isBodyOn(body);
            }
        }
        return sys.board.bodies.isBodyOn(body);
    }
    catch (err) { return false; }
}
// Marks the outages as seen (all of them, or the one whose alert id is given) so the dashboard stops showing their notice. The outage itself stays in the
// state: the calculation counts it as a loss for as long as it matters (see stormOutages) and the history records it. Returns how many were marked.
function dismissAutoSwgOutages(alertId?: string): number {
    let marked = 0;
    const outages: any[] = (state.autoSwg.outages || []).map((o: any) => {
        if (!o || o.dismissed || (typeof alertId === 'string' && 'outage-' + o.to !== alertId)) return o;
        marked++;
        return Object.assign({}, o, { dismissed: true });
    });
    if (marked > 0) {
        state.autoSwg.outages = outages;
        watchAutoSwg();
        state.autoSwg.emitEquipmentChange();
    }
    return marked;
}
function watchAutoSwg() {
    updateAutoSwgSuperChlorHold();
    updateAutoSwgPoolMathFeeder();
    try {
        let cfg = sys.autoSwg;
        if (state.autoSwg.awayTargetFc !== cfg.awayTargetFc) state.autoSwg.awayTargetFc = cfg.awayTargetFc;
        if (state.autoSwg.awayStatus !== cfg.awayStatus) { state.autoSwg.awayStatus = cfg.awayStatus; state.autoSwg.awayStartedAt = cfg.awayActive ? cfg.awayStartedAt : undefined; state.autoSwg.emitEquipmentChange(); }
        let put = (alerts: any[]) => {
            if (JSON.stringify(alerts) !== JSON.stringify(state.autoSwg.alerts || [])) {
                let was: any[] = state.autoSwg.alerts || [];
                for (const a of alerts) if (!was.some(w => w && w.id === a.id)) logger.info(`SWG Assist alert raised (${a.level}): ${a.text}`);
                for (const w of was) if (w && !alerts.some(a => a.id === w.id)) logger.info(`SWG Assist alert cleared: ${w.id}`);
                state.autoSwg.alerts = alerts; state.autoSwg.emitEquipmentChange();
            }
        };
        if (!cfg.enabled || cfg.chlorinatorId < 0) { put([]); return; }
        let chlorRecord = sys.chlorinators.toArray().find(c => c.id === cfg.chlorinatorId);
        let schlor = chlorRecord ? state.chlorinators.getItemById(chlorRecord.id, false) : undefined;
        let now = Date.now();
        let win = resolveAutoSwgRunWindow(cfg);
        let statusDesc = '';
        if (schlor) { try { let v: any = sys.board.valueMaps.chlorinatorStatus.transform(schlor.status); statusDesc = v && (v.desc || v.name) ? (v.desc || v.name) : String(schlor.status); } catch (err) { statusDesc = String(schlor.status); } }
        put(autoSwgWatch.evaluate({
            now: now,
            inRunWindow: inRunWindow(win.swgStartTime, win.swgStopTime, cfg.timezone, now),
            chlorinator: schlor ? { status: schlor.status, statusDesc: statusDesc, currentOutput: schlor.currentOutput, setpoint: schlor.poolSetpoint,
                powered: chlorRecord && !chlorRecord.disabled && autoSwgChlorinatorPowered(cfg, chlorRecord.body),
                commAgeSec: typeof schlor.lastComm === 'number' && schlor.lastComm > 0 ? Math.max(0, Math.round((now - schlor.lastComm) / 1000)) : undefined } : undefined,
            autoCheckEnabled: (cfg.autoCheckEnabled && cfg.autoApplyEnabled) || cfg.awayActive,
            autoCheckHours: cfg.autoCheckHours,
            lastCheckedAt: state.autoSwg.lastCheckedAt,
            checkError: state.autoSwg.error,
            stepAt: state.autoSwg.stepAt,
            tempsUnchangedMs: autoSwgTempsUnchangedMs(now),
            runWindow: { start: win.swgStartTime, stop: win.swgStopTime, scheduleNote: win.scheduleNote },
            outages: (state.autoSwg.outages || []).filter((o: any) => o && !o.dismissed),
        }));
    }
    catch (err) { logger.warn(`SWG Assist: could not update the dashboard alerts: ${err.message}`); }
}

let autoSwgSaltTimer: NodeJS.Timeout | undefined;
// The chlorinator SWG Assist controls: the one chosen in its settings, otherwise the first there is. What every chlorinator did is logged by the pool's
// own logging (ChlorinatorLogService.ts, on its own 10-minute timer); this only says which one's lines SWG Assist reads.
function assistChlorinatorId(): number | undefined {
    const chlors = sys.chlorinators.toArray();
    const rec = chlors.find(c => c.id === sys.autoSwg.chlorinatorId) || chlors[0];
    return rec ? rec.id : undefined;
}
function sampleAutoSwgSalt() {
    try { state.autoSwg.heartbeatAt = new Date().toISOString(); } catch (err) { /* the heartbeat is best effort */ }
    try { showAutoSwgArchiveStatus(); } catch (err) { /* the archive status is best effort */ }
    void updateHourlyProjection({ shareCode: sys.autoSwg.shareCode, poolName: sys.autoSwg.poolName, chlorCycle: autoSwgChlorCycle(sys.autoSwg) });
    watchAutoSwg();
    try {
        let cfg = sys.autoSwg;
        if (!cfg.enabled || cfg.chlorinatorId < 0) return;
        let chlorRecord = sys.chlorinators.toArray().find(c => c.id === cfg.chlorinatorId);
        if (!chlorRecord || chlorRecord.ignoreSaltReading) return;
        let schlor = state.chlorinators.getItemById(chlorRecord.id, false);
        if (schlor) {
            const now = Date.now();
            saltHistory.record(schlor.saltLevel, now, typeof schlor.lastComm === 'number' && schlor.lastComm > 0 ? Math.max(0, (now - schlor.lastComm) / 1000) : undefined);
        }
    }
    catch (err) { logger.warn(`SWG Assist: could not record the salt reading: ${err.message}`); }
}
export function armAutoSwgSaltLog() {
    if (typeof autoSwgSaltTimer !== 'undefined') return;
    detectAutoSwgOutage();
    const first = setTimeout(sampleAutoSwgSalt, 2 * 60 * 1000);
    first.unref();
    autoSwgSaltTimer = setInterval(sampleAutoSwgSalt, 10 * 60 * 1000);
    autoSwgSaltTimer.unref();
}

// The PoolMath history (the one-time pull of up to 48 months and the daily top-up) is read and kept current by PoolMathSync.ts, the pool's own feature, which
// works without SWG Assist. SWG Assist shows its status on its own state, ends Away protection when a top-up brings a new FC test, and gives the cell usage the
// SWG entries it wrote itself.
let autoSwgArchiveRunning = false;   // a sync started by hand: POST /state/autoSwg/history/poolmath/sync
function showAutoSwgArchiveStatus() {
    const st = poolMathSyncStatus();
    const a = state.autoSwg;
    if (a.archiveCount === st.count && a.archiveSyncedAt === st.syncedAt && a.archiveOldest === st.oldest && a.archiveError === st.error) return;
    a.archiveSyncedAt = st.syncedAt;
    a.archiveCount = st.count;
    a.archiveOldest = st.oldest;
    a.archiveError = st.error;
    a.emitEquipmentChange();
}
export function registerAutoSwgPoolMath() {
    // The SWG is dead-manned to the Pool circuit: it only has power with its own relay (the schedule SWG Assist follows) AND the Pool on. The pool's logging
    // records each change of that as a power event (from which the cell's 3-hour cycles are counted); other chlorinators keep the default (body on).
    setChlorinatorPowerSource(chlor => {
        if (chlor.id !== assistChlorinatorId()) return undefined;
        return autoSwgChlorinatorPowered(sys.autoSwg, typeof chlor.body !== 'undefined' ? chlor.body : 0);
    });
    setOwnSwgEntriesSource(id => id === assistChlorinatorId()
        ? toLocalSwgEntries(readAutoSwgHistory()).map(e => ({ ts: new Date(e.ts).getTime(), ppmPerDay: e.ppmPerDay, hrs: e.hrs, pct: e.pct }))
        : []);
    onPoolMathUpdated((kind, result) => {
        showAutoSwgArchiveStatus();
        // the Model Bench scores its variants against any new FC test
        poolAssistHost.emit('readings', Date.now());
        // Whatever the mode, PoolMath is read at least once a day by the top-up; a new test ends Away protection.
        if (kind === 'topUp' && typeof result !== 'undefined' && sys.autoSwg.enabled && sys.autoSwg.shareCode) {
            let newest: { value: number; ts: Date } | undefined;
            for (const f of archivedFcReadings()) if (!newest || f.ts.getTime() > newest.ts.getTime()) newest = f;
            if (newest) endAwayOnNewReading({ value: newest.value, ts: newest.ts.toISOString() }, true);
        }
    });
    showAutoSwgArchiveStatus();
}

// The SWG % Away protection may apply. With the Trip Maintenance Multiplier on, the maintenancePct is the flat % (see runAutoSwgRecommendation), so this is that
// plus any storm or outage extra. Otherwise: the recommendation (the glide to the target you set, plus what a storm or outage adds, which the calculation
// limits to stormMaxExtraPct points), but never below the maintenance %. Away protection can only add chlorine.
function awayBoundedPct(): number | undefined {
    let maintenance = state.autoSwg.maintenancePct, recommended = state.autoSwg.recommendedPct;
    if (typeof maintenance !== 'number' || isNaN(maintenance) || typeof recommended !== 'number' || isNaN(recommended)) return undefined;   // no usable check: nothing to apply
    return Math.round(Math.max(maintenance, Math.min(100, recommended)));
}

async function runAutoSwgAutoCheck() {
    autoSwgAutoCheckTimer = undefined;
    autoSwgLastAutoCheckAttemptAt = Date.now();
    let cfg = sys.autoSwg;
    // Turned off, or the return date passed, since this cycle was armed.
    if (!cfg.enabled || !(cfg.autoApplyEnabled || cfg.awayActive)) return;
    try {
        // Same decision as the "Refresh and Apply" button: stay on course for an in-flight
        // target unless the projected FC has strayed past the new-target-date threshold (or
        // there's no in-flight target left), in which case start a new one.
        let skipped = await runAutoSwgRecommendation('auto', cfg.autoApplyEnabled ? 'Automatic check.' : 'Automatic check (Away protection).');
        if (skipped) logger.info(`SWG Assist: automatic check skipped. ${skipped}`);
        else if (cfg.autoApplyEnabled) await applyAutoSwgRecommendation(true, undefined, 'automatic-check');
        else {
            // Away protection only: the % is held within its limits.
            let bounded = awayBoundedPct();
            if (typeof bounded === 'undefined') { logger.info('SWG Assist: Away protection had no usable recommendation to apply.'); return; }
            if (bounded !== state.autoSwg.recommendedPct) logger.info(`SWG Assist: Away protection held the recommended ${state.autoSwg.recommendedPct}% to ${bounded}%, the maintenance %.`);
            await applyAutoSwgRecommendation(true, bounded, 'automatic-check');
        }
    }
    catch (err) { logger.error(`SWG Assist: automatic check/apply failed: ${err.message}`); }
    finally {
        armAutoSwgAutoCheck();
        runAutoSwgAutoTune().catch(err => logger.error(`SWG Assist: auto tune failed: ${err.message}`));
        benchCheck();
    }
}

// The Model Bench (the Pool Assist plugin) freezes its variants' fits and refreshes its CYA and acid advice: after the automatic check and after Check Now,
// Refine, Refresh and Apply, and Apply. It only reads and writes its own files, is not waited for, and skips itself while busy. Nothing happens while the
// plugin is not loaded.
// The check works from the time the calculation just made was triggered (SwgAssistTrigger.ts), else from now.
function benchCheck() {
    poolAssistHost.emit('check', checkTrigger.benchCheckTime());
}

export class StateRoute {
    public static initRoutes(app: express.Application) {
        // before anything below reads the settings that depend on the history gate (Equipment.ts: tuningAvailable, automationAvailable)
        registerAutoSwgReadiness();
        // Moves what an install has of the old SWG Assist logging (data files, share code, cell settings) to the pool's logging feature, before that starts.
        migrateToChlorinatorLog();
        ChlorinatorState.onPoolSetpointChanged = (chlor, previous, current) => {
            if (sys.autoSwg.chlorinatorId !== chlor.id) return;
            if (autoSwgApplyInFlight && autoSwgApplyInFlight.pct === current && Date.now() - autoSwgApplyInFlight.at < AUTO_SWG_APPLY_ECHO_MS) return;
            // Someone changed the setpoint by hand: they've taken over, so don't step it later.
            if (state.autoSwg.stepAt) logger.info(`SWG Assist: SWG % changed manually to ${current}%; cancelling the pending step.`);
            clearAutoSwgStep();
            logManualSwgChange(previous, current);
            // Any not-yet-applied calculation preview is now stale (its "current %" input no
            // longer holds, and its recommendation was passed over) -- clear it the same way
            // Cancel does, then record the override as what's actually running now so the
            // status popup/panel doesn't keep showing the superseded recommendation.
            clearAutoSwgCalculation();
            state.autoSwg.lastAppliedAt = new Date().toISOString();
            state.autoSwg.lastAppliedPct = current;
            state.autoSwg.lastAppliedRationale = [`Manually changed from ${previous}% to ${current}%.`];
            // A manual override abandons whatever glide-to-target was in flight -- there's
            // no original deadline left to refine toward.
            state.autoSwg.lastAppliedTargetDate = undefined;
            state.autoSwg.lastAppliedTargetWarning = undefined;
            state.autoSwg.lastAppliedTargetInfo = undefined;
            state.autoSwg.lastAppliedStaleFcNote = undefined;
            state.autoSwg.lastAppliedFcAnomalyNote = undefined;
            state.autoSwg.lastAppliedBandMode = undefined;
            state.autoSwg.lastAppliedProjectedFc = undefined;
            state.autoSwg.lastAppliedAvgConsumption = undefined;
            state.autoSwg.lastAppliedBandReachAt = undefined;
            state.autoSwg.lastAppliedBandStaleAt = undefined;
            state.autoSwg.lastAppliedRatingNote = undefined;
            // A human just acted directly on the chlorinator -- nothing unreviewed left to warn about.
            state.autoSwg.lastAutoApplyLargeChange = false;
            state.autoSwg.emitEquipmentChange();
        };
        armAutoSwgStep(AUTO_SWG_STEP_MIN_DELAY_MS);
        armAutoSwgAutoCheck(AUTO_SWG_AUTO_CHECK_MIN_DELAY_MS);
        registerAutoSwgPoolMath();
        armAutoSwgSaltLog();
        // The FC line of the Water panel: the FC tests (from the local PoolMath archive) and the projected FC at each point a calculation was used (see
        // AutoSwgProjection.ts), oldest first. It reads local files only and never contacts PoolMath: GET /state/autoSwg/fc?days=30
        // The shadow model's records (SwgAssistShadow.ts): GET /state/autoSwg/shadow?days=30. Each check's % with the chosen model beside the % applied.
        app.get('/state/autoSwg/shadow', (req, res, next) => {
            try {
                let days = parseInt(req.query.days as string, 10);
                if (isNaN(days) || days < 1 || days > SHADOW_KEEP_DAYS) days = 30;
                return res.status(200).send({ model: sys.autoSwg.shadowModel, maxAgeHours: SHADOW_MAX_AGE_MS / 3600000, records: readShadow(days) });
            }
            catch (err) { next(err); }
        });
        app.get('/state/autoSwg/fc', (req, res, next) => {
            try {
                if (!sys.autoSwg.shareCode) return res.status(404).send({ error: 'SWG Assist is not configured.' });
                let days = parseInt(req.query.days as string, 10);
                if (isNaN(days) || days < 1 || days > 365) days = 30;
                let from = Date.now() - days * 86400000;
                let tests = archivedFcReadings().filter(x => x.ts.getTime() >= from).map(x => ({ t: x.ts.getTime(), fc: x.value, source: 'poolmath' }));
                // What SWG Assist was steering to over the period, step by step (see AutoSwgSteps.ts): a range, a single target, or nothing.
                const cfg = sys.autoSwg;
                const history = readAutoSwgHistory();
                const steps = buildSteps(history, { enabled: cfg.enabled, controlMode: cfg.controlMode, fcLow: cfg.fcLow, fcHigh: cfg.fcHigh, targetFc: cfg.targetFc, awayEnabled: cfg.awayEnabled, awayTargetFc: cfg.awayTargetFc },
                    from, Date.now(), rangeSince(history, cfg.controlModeSince));
                // the projection log is the line of whatever drove each run: the built-in calculation or the active model (AutoSwgProjection.ts modelPoints)
                return res.status(200).send({ units: 'ppm', days: days, tests: tests, projection: projectionLog.read(days), steps: steps });
            }
            catch (err) { next(err); }
        });
        // What the chlorinator actually did, hour by hour: GET /state/autoSwg/output?days=30. The old path of GET /state/chlorinator/outputLog, for the chlorinator
        // SWG Assist controls.
        app.get('/state/autoSwg/output', (req, res, next) => {
            try {
                let days = parseInt(req.query.days as string, 10);
                if (isNaN(days) || days < 1 || days > 1461) days = 30;   // the log keeps 48 months
                const id = assistChlorinatorId();
                return res.status(200).send({ days: days, hours: typeof id === 'number' ? chlorinatorLog.read(days, Date.now(), id, firstChlorinatorId()) : [] });
            }
            catch (err) { next(err); }
        });
        // The chlorinator's salt reading, day by day (median, lowest, highest), and any recent fall in it.
        app.get('/state/autoSwg/salt', (req, res, next) => {
            try {
                let days = parseInt(req.query.days as string, 10);
                if (isNaN(days) || days < 1 || days > 400) days = 400;
                let gallons = sys.autoSwg.gallons;
                let additions = archivedSaltAdditions().filter(a => a.ts.getTime() >= Date.now() - days * 86400000).map(a => ({ ts: a.ts.toISOString(), pounds: Math.round(a.pounds * 10) / 10, ppm: Math.round(saltAdditionPpm(a.pounds, gallons)) }));
                return res.status(200).send({ samples: saltHistory.count(), recentDrop: saltHistory.recentDrop(Date.now(), autoSwgSaltAdditions()) || null, additions: additions, daily: saltHistory.daily(days) });
            }
            catch (err) { next(err); }
        });
        armWeatherLog();
        // The hourly weather log: GET /state/weather/hourly?days=7, /state/weather/daily?days=30 (days are the station's local days) and /state/weather/status.
        app.get('/state/weather/hourly', (req, res, next) => {
            try {
                let days = parseFloat(req.query.days as string);
                if (isNaN(days) || days <= 0 || days > 800) days = 7;
                let cfg = config.getSection('weather');
                return res.status(200).send({ stationId: weatherHistory.getStatus(cfg).stationId, units: cfg.units === 'm' ? 'm' : 'e', days: days, hours: weatherHistory.hours(cfg, Date.now() - days * 86400000) });
            }
            catch (err) { next(err); }
        });
        app.get('/state/weather/daily', (req, res, next) => {
            try {
                let days = parseFloat(req.query.days as string);
                if (isNaN(days) || days <= 0 || days > 800) days = 30;
                let cfg = config.getSection('weather');
                return res.status(200).send({ stationId: weatherHistory.getStatus(cfg).stationId, units: cfg.units === 'm' ? 'm' : 'e', days: days, daily: weatherHistory.daily(cfg, Date.now() - days * 86400000) });
            }
            catch (err) { next(err); }
        });
        // The conditions log (controller/SensorHistory.ts): its hours, the hour in progress, its events (with the ones rebuilt from the solar log),
        // and a rebuild of those.
        app.get('/state/conditions/hours', (req, res, next) => {
            try {
                let days = parseFloat(req.query.days as string);
                if (isNaN(days) || days <= 0 || days > 800) days = 2;
                const now = Date.now();
                const from = now - days * 86400000, hours = sensorHistory.hours(from, now);
                // fill=false: the log's lines as written. Otherwise every hour also carries the weather station's air (airStation) and, where the
                // pool's air sensor has no reading, an estimate from it (airFill), kept apart from `air` (stationAirFill).
                const cfg = config.getSection('weather');
                if (req.query.fill === 'false' || !weatherHistory.getStatus(cfg).stationId) return res.status(200).send({ days: days, hours: hours, current: sensorHistory.current() });
                const toF = (x: number) => cfg.units === 'm' ? x * 9 / 5 + 32 : x;
                const station = weatherHistory.hours(cfg, from - 86400000, now).map(w => ({ t: w.t, lt: w.lt, temp: typeof w.temp === 'number' ? toF(w.temp) : undefined }));
                const f = stationAirFill(hours, station, from, now);
                return res.status(200).send({ days: days, hours: f.hours, current: sensorHistory.current(), airFill: { source: 'station', stationId: weatherHistory.getStatus(cfg).stationId, offset: f.offset, offsetHours: f.offsetHours, filled: f.filled } });
            }
            catch (err) { next(err); }
        });
        app.get('/state/conditions/events', (req, res, next) => {
            try {
                let days = parseFloat(req.query.days as string);
                if (isNaN(days) || days <= 0 || days > 800) days = 7;
                const now = Date.now();
                return res.status(200).send({ days: days, events: sensorHistory.events(now - days * 86400000, now + 60000, req.query.backfill !== 'false') });
            }
            catch (err) { next(err); }
        });
        app.post('/state/conditions/backfill', async (req, res, next) => {
            try { return res.status(200).send(await rebuildConditionBackfill()); }
            catch (err) { next(err); }
        });
        app.get('/state/weather/status', (req, res, next) => {
            try { return res.status(200).send(weatherHistory.getStatus(config.getSection('weather'))); }
            catch (err) { next(err); }
        });
        // Today and yesterday with the station's latest report, for the dashboard.
        app.get('/state/weather/summary', async (req, res, next) => {
            try { return res.status(200).send(await weatherHistory.summary(config.getSection('weather'))); }
            catch (err) { next(err); }
        });
        app.get('/state/rs485Port/:id', async (req, res, next) => {
            try {
                let portId = parseInt(req.params.id, 10);
                if (isNaN(portId)) throw new ServiceParameterError(`RS485 port id not supplied`, '/state/rs485Port/:id', 'portId', req.params.id);
                let cfg = config.getSection(portId === 0 ? 'controller.comms' : `controller.comms${portId}`);
                if (typeof cfg === 'undefined') throw new ServiceParameterError(`RS485 port id not found`, '/state/rs485Port/:id', 'portId', req.params.id);
                let port = conn.findPortById(portId);
                let sport: any = {
                    portId: portId,
                    enabled: cfg.enabled || false,
                    netConnect: cfg.netConnect,
                    reconnects: 0,
                    inactivityRetry: cfg.inactivityRetry,
                    isOpen: false,
                    mock: cfg.mock || false
                }
                if (cfg.netConnect) sport.netConnect = { host: cfg.netHost, port: cfg.netPort }
                else if (typeof cfg.type !== 'undefined' && cfg.type === 'screenlogic'){
                    sport.screenlogic = cfg.screenlogic;
                }
                else sport.settings = extend(true, { name: cfg.rs485Port }, cfg.portSettings);
                if (typeof port !== 'undefined' && port.type !== 'screenlogic') {
                    let stats = port.stats;
                    sport.reconnects = port.reconnects;
                    sport.isOpen = port.isOpen;
                    sport.received = {
                        bytes: stats.bytesReceived,
                        success: stats.recSuccess,
                        failed: stats.recFailed,
                        collisions: stats.recCollisions,
                        rewinds: stats.recFRewinds,
                        failureRate: stats.recFailureRate
                    };
                    sport.sent = {
                        bytes: stats.bytesSent,
                        success: stats.sndSuccess,
                        aborted: stats.sndAborted,
                        retries: stats.sndRetries,
                        failureRate: stats.sndFailureRate
                    }
                }
                res.status(200).send(sport);
            }
            catch (err) { next(err); }
        });
        app.get('/state/chemController/:id', (req, res) => {
            res.status(200).send(state.chemControllers.getItemById(parseInt(req.params.id, 10)).getExtended());
        });
        app.get('/state/chemDoser/:id', (req, res) => {
            res.status(200).send(state.chemDosers.getItemById(parseInt(req.params.id, 10)).getExtended());
        });
        app.put('/state/chemController', async (req, res, next) => {
            try {
                let schem = await sys.board.chemControllers.setChemControllerStateAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser', async (req, res, next) => {
            try {
                let schem = await sys.board.chemDosers.setChemDoserStateAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemController/manualDose', async (req, res, next) => {
            try {
                let schem = await sys.board.chemControllers.manualDoseAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser/manualDose', async (req, res, next) => {
            try {
                let schem = await sys.board.chemDosers.manualDoseAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });

        app.put('/state/chemController/manualMix', async (req, res, next) => {
            try {
                logger.debug(`Starting manual mix`);
                let schem = await sys.board.chemControllers.manualMixAsync(req.body);
                logger.debug(`Started manual mix`);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser/manualMix', async (req, res, next) => {
            try {
                let schem = await sys.board.chemDosers.manualMixAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.get('/state/chemController/:id/doseHistory', (req, res) => {
            let schem = state.chemControllers.getItemById(parseInt(req.params.id));
            let hist = { ph: [], orp: [] };
            for (let i = 0; i < schem.ph.doseHistory.length; i++)
                hist.ph.push(schem.ph.doseHistory[i]);
            for (let i = 0; i < schem.orp.doseHistory.length; i++)
                hist.orp.push(schem.orp.doseHistory[i]);
            return res.status(200).send(hist);
        });
        app.get('/state/chemDoser/:id/doseHistory', (req, res) => {
            let schem = state.chemDosers.getItemById(parseInt(req.params.id));
            return res.status(200).send(schem.doseHistory);
        });

        app.put('/state/chemController/:id/doseHistory/orp/clear', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                schem.orp.doseHistory = [];
                schem.orp.calcDoseHistory();
                return res.status(200).send(schem.orp.doseHistory);
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser/:id/doseHistory/clear', async (req, res, next) => {
            try {
                let schem = state.chemDosers.getItemById(parseInt(req.params.id));
                schem.doseHistory = [];
                schem.calcDoseHistory();
                return res.status(200).send(schem.doseHistory);
            }
            catch (err) { next(err); }
        });

        app.put('/state/chemController/:id/doseHistory/ph/clear', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                schem.ph.doseHistory = [];
                schem.ph.calcDoseHistory();
                return res.status(200).send(schem.ph.doseHistory);
            }
            catch (err) { next(err); }

        });
        app.get('/state/chemController/:id/doseLog/ph', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                let filter = req.body || {};
                let dh = await DataLogger.readFromEndAsync(`chemDosage_${schem.ph.chemType}.log`, ChemicalDoseState, (lineNumber: number, entry: ChemicalDoseState, arr: ChemicalDoseState[]): boolean => {
                    if (entry.id !== schem.id) return false;
                    if (typeof filter.lines !== 'undefined' && filter.lines <= arr.length) return false;
                    if (typeof filter.date !== 'undefined' && entry.end < filter.date) return false;
                    return true;
                });
                return res.status(200).send(dh);
            }
            catch (err) { next(err); }
        });
        app.get('/state/chemDoser/:id/doseLog', async (req, res, next) => {
            try {
                let schem = state.chemDosers.getItemById(parseInt(req.params.id));
                let filter = req.body || {};
                let dh = await DataLogger.readFromEndAsync(`chemDosage_Peristalic.log`, ChemicalDoseState, (lineNumber: number, entry: ChemicalDoseState, arr: ChemicalDoseState[]): boolean => {
                    if (entry.id !== schem.id) return false;
                    if (typeof filter.lines !== 'undefined' && filter.lines <= arr.length) return false;
                    if (typeof filter.date !== 'undefined' && entry.end < filter.date) return false;
                    return true;
                });
                return res.status(200).send(dh);
            }
            catch (err) { next(err); }
        });

        app.search('/state/chemController/:id/doseLog/ph', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                let filter = req.body || {};
                let dh = DataLogger.readFromEnd(`chemDosage_${schem.ph.chemType}.log`, ChemicalDoseState, (lineNumber: number, entry: ChemicalDoseState, arr: ChemicalDoseState[]): boolean => {
                    if (entry.id !== schem.id) return;
                    if (typeof filter.lines !== 'undefined' && filter.lines <= arr.length) return false;
                    if (typeof filter.date !== 'undefined' && entry.end < filter.date) return false;
                    return true;
                });
                return res.status(200).send(dh);
            }
            catch (err) { next(err); }
        });
        app.get('/state/chemController/:id/doseLog/orp', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                let filter = req.body || {};
                let dh = await DataLogger.readFromEndAsync(`chemDosage_orp.log`, ChemicalDoseState, (lineNumber: number, entry: ChemicalDoseState, arr: ChemicalDoseState[]): boolean => {
                    if (entry.id !== schem.id) return false;
                    if (typeof filter.lines !== 'undefined' && filter.lines <= arr.length) return false;
                    if (typeof filter.date !== 'undefined' && entry.end < filter.date) return false;
                    return true;
                });
                return res.status(200).send(dh);
            }
            catch (err) { next(err); }
        });
        app.search('/state/chemController/:id/doseLog/orp', async (req, res, next) => {
            try {
                let schem = state.chemControllers.getItemById(parseInt(req.params.id));
                let filter = req.body || {};
                let dh = DataLogger.readFromEnd(`chemDosage_orp.log`, ChemicalDoseState, (lineNumber: number, entry: ChemicalDoseState, arr: ChemicalDoseState[]): boolean => {
                    if (entry.id !== schem.id) return;
                    if (typeof filter.lines !== 'undefined' && filter.lines <= arr.length) return false;
                    if (typeof filter.date !== 'undefined' && entry.end < filter.date) return false;
                    return true;
                });
                return res.status(200).send(dh);
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemController/cancelDosing', async (req, res, next) => {
            try {
                let schem = await sys.board.chemControllers.cancelDosingAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser/cancelDosing', async (req, res, next) => {
            try {
                let schem = await sys.board.chemDosers.cancelDosingAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemController/cancelMixing', async (req, res, next) => {
            try {
                let schem = await sys.board.chemControllers.cancelMixingAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });
        app.put('/state/chemDoser/cancelMixing', async (req, res, next) => {
            try {
                let schem = await sys.board.chemDosers.cancelMixingAsync(req.body);
                return res.status(200).send(schem.getExtended());
            }
            catch (err) { next(err); }
        });

        // Registered before /state/chlorinator/:id, which would otherwise take 'outputLog' and 'usage' as an id.
        // What each chlorinator actually did, hour by hour (see ChlorinatorLog.ts): GET /state/chlorinator/outputLog?days=30[&id=1]
        app.get('/state/chlorinator/outputLog', (req, res, next) => {
            try {
                let days = typeof req.query.days !== 'undefined' ? parseInt(req.query.days as string, 10) : 30;
                if (isNaN(days) || days < 1) days = 30;
                days = Math.min(days, 1461); // 48 months, what the log keeps
                const id = typeof req.query.id !== 'undefined' ? parseInt(req.query.id as string, 10) : undefined;
                if (typeof id !== 'undefined' && (isNaN(id) || !sys.chlorinators.find(c => c.id === id)))
                    return res.status(404).send({ error: 'Chlorinator not found.' });
                return res.status(200).send({ days: days, id: id, hours: chlorinatorLog.read(days, Date.now(), id, firstChlorinatorId()) });
            } catch (err) { next(err); }
        });
        // When each chlorinator's power came on and went off (see ChlorinatorPowerLog.ts): GET /state/chlorinator/powerLog?days=30[&id=1]
        app.get('/state/chlorinator/powerLog', (req, res, next) => {
            try {
                let days = typeof req.query.days !== 'undefined' ? parseInt(req.query.days as string, 10) : 30;
                if (isNaN(days) || days < 1) days = 30;
                days = Math.min(days, 1461);
                const id = typeof req.query.id !== 'undefined' ? parseInt(req.query.id as string, 10) : undefined;
                if (typeof id !== 'undefined' && (isNaN(id) || !sys.chlorinators.find(c => c.id === id)))
                    return res.status(404).send({ error: 'Chlorinator not found.' });
                return res.status(200).send({ days: days, id: id, events: chlorinatorPowerLog.read(days, Date.now(), id) });
            } catch (err) { next(err); }
        });
        // The cell's totals: GET /state/chlorinator/usage?id=1
        app.get('/state/chlorinator/usage', (req, res, next) => {
            try {
                const u = cellUsageInfo(parseInt(req.query.id as string, 10));
                if (!u) return res.status(404).send({ error: 'Chlorinator not found.' });
                return res.status(200).send(u);
            } catch (err) { next(err); }
        });
        app.get('/state/chlorinator/:id', (req, res) => {
            res.status(200).send(state.chlorinators.getItemById(parseInt(req.params.id, 10), false).getExtended());
        });
        app.get('/state/circuit/:id', (req, res) => {
            res.status(200).send(state.circuits.getItemById(parseInt(req.params.id, 10)).get());
        });
        app.get('/state/feature/:id', (req, res) => {
            res.status(200).send(state.features.getItemById(parseInt(req.params.id, 10)).get());
        });
        app.get('/state/schedule/:id', (req, res) => {
            res.status(200).send(state.schedules.getItemById(parseInt(req.params.id, 10)).get());
        });
        app.get('/state/circuitGroup/:id', (req, res) => {
            res.status(200).send(state.circuitGroups.getItemById(parseInt(req.params.id, 10)).get());
        });

        app.get('/state/pump/:id', (req, res) => {
            // todo: need getInterfaceById.get() for features
            let pump = state.pumps.getItemById(parseInt(req.params.id, 10));
            return res.status(200).send(pump.getExtended());
        });
        app.put('/state/circuit/setState', async (req, res, next) => {
            try {
                // Do some work to allow the legacy state calls to work.  For some reason the state value is generic while all of the
                // circuits are actually binary states.  While this may need to change in the future it seems like a distant plan
                // that circuits would have more than 2 states.  Not true for other equipment but certainly true for individual circuits/features/groups.
                let isOn = utils.makeBool(typeof req.body.isOn !== 'undefined' ? req.body.isOn : req.body.state);
                //state.circuits.setCircuitState(parseInt(req.body.id, 10), utils.makeBool(req.body.state));
                let cstate = await sys.board.circuits.setCircuitStateAsync(parseInt(req.body.id, 10), isOn);
                return res.status(200).send(cstate.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/circuitGroup/setState', async (req, res, next) => {
            console.log(`request:  ${JSON.stringify(req.body)}... id: ${req.body.id}  state: ${req.body.state} isOn: ${req.body.isOn}`);
            let isOn = utils.makeBool(typeof req.body.isOn !== 'undefined' ? req.body.isOn : req.body.state);
            let cstate = await sys.board.circuits.setCircuitGroupStateAsync(parseInt(req.body.id, 10), isOn);
            return res.status(200).send(cstate.get(true));
        });
        app.put('/state/lightGroup/setState', async (req, res, next) => {
            console.log(`request:  ${JSON.stringify(req.body)}... id: ${req.body.id}  state: ${req.body.state} isOn: ${req.body.isOn}`);
            let isOn = utils.makeBool(typeof req.body.isOn !== 'undefined' ? req.body.isOn : req.body.state);
            let cstate = await sys.board.circuits.setLightGroupStateAsync(parseInt(req.body.id, 10), isOn);
            return res.status(200).send(cstate.get(true));
        });
        app.put('/state/circuit/toggleState', async (req, res, next) => {
            try {
                let cstate = await sys.board.circuits.toggleCircuitStateAsync(parseInt(req.body.id, 10));
                return res.status(200).send(cstate.get(true));
            }
            catch (err) {next(err);}
        });    
        app.put('/state/feature/toggleState', async (req, res, next) => {
            try {
                let fstate = await sys.board.features.toggleFeatureStateAsync(parseInt(req.body.id, 10));
                return res.status(200).send(fstate.get(true));
            }
            catch (err) {next(err);}
        });    
        app.put('/state/circuit/setTheme', async (req, res, next) => {
            try {
                let theme = await state.circuits.setLightThemeAsync(parseInt(req.body.id, 10), sys.board.valueMaps.lightThemes.encode(req.body.theme));
               return res.status(200).send(theme.get(true));
            } 
            catch (err) { next(err); }
        });
        app.put('/state/light/setTheme', async (req, res, next) => {
            try {
                let theme = await state.circuits.setLightThemeAsync(parseInt(req.body.id, 10), sys.board.valueMaps.lightThemes.encode(req.body.theme));
                return res.status(200).send(theme.get(true));
            }
            catch (err) { next(err); }
        });

        app.put('/state/light/runCommand', async (req, res, next) => {
            try {
                let slight = await sys.board.circuits.runLightCommandAsync(req.body);
                return res.status(200).send(slight.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/:id/colorSync', async (req, res, next) => {
            try {
                let slight = await sys.board.circuits.runLightCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorsync' });
                return res.status(200).send(slight.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/:id/colorHold', async (req, res, next) => {
            try {
                let slight = await sys.board.circuits.runLightCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorhold' });
                return res.status(200).send(slight.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/:id/colorRecall', async (req, res, next) => {
            try {
                let slight = await sys.board.circuits.runLightCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorecall' });
                return res.status(200).send(slight.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/:id/lightThumper', async (req, res, next) => {
            try {
                let slight = await sys.board.circuits.runLightCommandAsync({ id: parseInt(req.params.id, 10), command: 'lightthumper' });
                return res.status(200).send(slight.get(true));
            }
            catch (err) { next(err); }
        });

/*         app.put('/state/intellibrite/setTheme', (req, res) => {
            let id = sys.board.equipmentIds.circuitGroups.start; 
            if (typeof req.body.theme !== 'undefined') id = parseInt(req.body.id, 10);
            sys.board.circuits.setLightGroupThemeAsync(id ,parseInt(req.body.theme, 10));
            return res.status(200).send('OK');
        }); */
        app.put('/state/temps', async (req, res, next) => {
            try {
                let controller = await sys.board.system.setTempsAsync(req.body);
                return res.status(200).send(controller.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/circuit/setDimmerLevel', async (req, res, next) => {
            try {
                let cstate = await sys.board.circuits.setDimmerLevelAsync(parseInt(req.body.id, 10), parseInt(req.body.level, 10));
                return res.status(200).send(cstate.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/setBrightness', async (req, res, next) => {
            try {
                let cstate = await sys.board.circuits.setDimmerLevelAsync(
                    parseInt(req.body.id, 10),
                    parseInt(typeof req.body.level !== 'undefined' ? req.body.level : req.body.brightness, 10)
                );
                return res.status(200).send(cstate.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/light/setColor', async (req, res, next) => {
            try {
                let cstate = await sys.board.circuits.setLightColorAsync(parseInt(req.body.id, 10), {
                    red: parseInt(typeof req.body.red !== 'undefined' ? req.body.red : req.body.r, 10),
                    green: parseInt(typeof req.body.green !== 'undefined' ? req.body.green : req.body.g, 10),
                    blue: parseInt(typeof req.body.blue !== 'undefined' ? req.body.blue : req.body.b, 10)
                });
                return res.status(200).send(cstate.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/feature/setState', async (req, res, next) => {
            try {
                let isOn = utils.makeBool(typeof req.body.isOn !== 'undefined' ? req.body.isOn : req.body.state);
                let fstate = await state.features.setFeatureStateAsync(req.body.id, isOn);
                return res.status(200).send(fstate.get(true));
            }
            catch (err){ next(err); }
        });
        // The last 24 hours of each body's temperature, for the dashboard's Water panel (see State.getTempHistory), or with
        // ?range=week, month or year the hourly (daily for a month or a year) summary of that long.
        app.get('/state/temps/history', (req, res, next) => {
            try { return res.status(200).send(state.getTempHistory(typeof req.query.range === 'string' ? req.query.range : undefined)); }
            catch (err) { next(err); }
        });
        // Every kind of history any part of njsPC offers (see controller/History.ts): [{ id, source, sourceName, kind, name, unit, group, style, future? }].
        // Registered before /state/:section, which would otherwise take 'history' as a section.
        registerBuiltInHistorySources();
        // SWG Assist's projected FC and FC range, beside the PoolMath FC tests in the History panel's FC view.
        historyRegistry.register(autoSwgHistorySource);
        app.get('/state/history/kinds', (req, res, next) => {
            try { return res.status(200).send(historyRegistry.kinds()); } catch (err) { next(err); }
        });
        // The points of the given kinds: ?kinds=temps:body1,poolMath:fc &days=N (default 1) or &from=&to= (ms or a date; to may be ahead of now)
        // -> { from, to, series: { <id>: [{ t, v?, lo?, hi?, text?, o? }] } }, times in ms, oldest first; kinds with no points are left out.
        app.get('/state/history', (req, res, next) => {
            try {
                const q = parseHistoryQuery(req.query);
                if ('error' in q) return res.status(400).send({ error: q.error });
                return res.status(200).send({ from: q.from, to: q.to, series: historyRegistry.series(q.kinds, q.from, q.to) });
            } catch (err) { next(err); }
        });
        app.put('/state/body/heatMode', async (req, res, next) => {
            // RKS: 06-24-20 -- Changed this so that users can send in the body id, circuit id, or the name.
            try {
                // Map the mode that was passed in.  This should accept the text based name or the ordinal id value.
                let mode = parseInt(req.body.mode, 10);
                let val;
                if (isNaN(mode)) mode = parseInt(req.body.heatMode, 10);
                if (!isNaN(mode)) val = sys.board.valueMaps.heatModes.transform(mode);
                else {
                    let smode = req.body.mode || req.body.heatMode;
                    if (typeof smode === 'string') smode = smode.toLowerCase();
                    else {
                        return next(new ServiceParameterError(`Invalid mode supplied ${req.body.mode || req.body.heatMode}.`, 'body', 'heatmode', smode));
                    }
                    val = sys.board.valueMaps.heatModes.transformByName(smode);
                    if (typeof val.val === 'undefined') {
                        return next(new ServiceParameterError(`Invalid value for heatMode: ${req.body.mode}`, 'body', 'heatMode', mode));
                    }
                }
                mode = val.val;
                let body = sys.bodies.findByObject(req.body);
                if (typeof body === 'undefined') return next(new ServiceParameterError(`Cannot set body heatMode.  You must supply a valid id, circuit, name, or type for the body`, 'body', 'id', req.body.id));
                let tbody = await sys.board.bodies.setHeatModeAsync(body, mode);
                return res.status(200).send(tbody.get(true));
            } catch (err) { next(err); }
        });
        app.put('/state/body/setPoint', async (req, res, next) => {
            // RKS: 06-24-20 -- Changed this so that users can send in the body id, circuit id, or the name.
            // RKS: 05-14-21 -- Added cooling setpoints for the body.
            try {
                
                let body = sys.bodies.findByObject(req.body);
                if (typeof body === 'undefined') return next(new ServiceParameterError(`Cannot set body setPoint.  You must supply a valid id, circuit, name, or type for the body`, 'body', 'id', req.body.id));
                if (typeof req.body.coolSetpoint !== 'undefined' && !isNaN(parseInt(req.body.coolSetpoint, 10)))
                    await sys.board.bodies.setCoolSetpointAsync(body, parseInt(req.body.coolSetpoint, 10));
                if (typeof req.body.heatSetpoint !== 'undefined' && !isNaN(parseInt(req.body.heatSetpoint, 10)))
                    await sys.board.bodies.setHeatSetpointAsync(body, parseInt(req.body.heatSetpoint, 10));
                else if (typeof req.body.setPoint !== 'undefined' && !isNaN(parseInt(req.body.setPoint, 10)))
                    await sys.board.bodies.setHeatSetpointAsync(body, parseInt(req.body.setPoint, 10));
                let tbody = state.temps.bodies.getItemById(body.id);
                return res.status(200).send(tbody.get(true));
            } catch (err) { next(err); }
        });
        app.put('/state/chlorinator', async (req, res, next) => {
            try {
                let schlor = await sys.board.chlorinator.setChlorAsync(req.body);
                return res.status(200).send(schlor.get(true));
            } catch (err) { next(err); }
        });
        // Counts the cell's totals again from its install date: PUT /state/chlorinator/recountUsage { id }
        app.put('/state/chlorinator/recountUsage', (req, res, next) => {
            try {
                const id = Number(req.body.id);
                const chlor = sys.chlorinators.find(c => c.id === id);
                if (!chlor) return res.status(404).send({ error: 'Chlorinator not found.' });
                if (!chlor.cellInstalledDate) return res.status(400).send({ error: 'The chlorinator has no cell install date.' });
                recountCellUsage(id);
                return res.status(200).send(cellUsageInfo(id));
            } catch (err) { next(err); }
        });
        // Sets the cell's totals by hand: PUT /state/chlorinator/resetUsage { id, usageHours, usagePounds?, usageRunHours? }
        app.put('/state/chlorinator/resetUsage', (req, res, next) => {
            try {
                const id = Number(req.body.id);
                if (!Number.isInteger(id) || id <= 0)
                    return res.status(400).send({ error: 'A valid chlorinator id is required.' });
                const chlor = sys.chlorinators.find(c => c.id === id);
                if (!chlor) return res.status(404).send({ error: 'Chlorinator not found.' });
                const schlor = state.chlorinators.getItemById(id, false);
                const hours = typeof req.body.usageHours === 'undefined' ? 0 : req.body.usageHours;
                if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0)
                    return res.status(400).send({ error: 'Cell usage must be a non-negative number of hours.' });
                // The pounds are given, or worked out from the hours at the cell's rating.
                const lbs = chlor.cellLbsPerDay;
                const pounds = typeof req.body.usagePounds === 'undefined' ? (lbs > 0 ? hours * lbs / 24 : 0) : req.body.usagePounds;
                if (typeof pounds !== 'number' || !Number.isFinite(pounds) || pounds < 0)
                    return res.status(400).send({ error: 'Cell usage must be a non-negative number of pounds.' });
                const runHours = typeof req.body.usageRunHours === 'undefined' ? 0 : req.body.usageRunHours;
                if (typeof runHours !== 'number' || !Number.isFinite(runHours) || runHours < 0)
                    return res.status(400).send({ error: 'Cell run time must be a non-negative number of hours.' });
                schlor.resetUsage(hours, pounds, Date.now(), runHours);
                schlor.emitEquipmentChange();
                return res.status(200).send(schlor.getExtended());
            } catch (err) { next(err); }
        });
        // The PoolMath history archive: when it was pulled, how many entries, how far back, and the pool's details from PoolMath.
        app.get('/state/poolMath', (req, res, next) => {
            try { return res.status(200).send(poolMathSyncStatus()); } catch (err) { next(err); }
        });
        // Every kind of data in the PoolMath archive: [{ kind, name, unit, group, count, first, last, selected }], selected = shown as history.
        // The PoolMath SWG log's status: credentials file found, last sign-in, last error, entries waiting (never the user, password or token).
        app.get('/state/poolMath/swgLog', (req, res, next) => {
            try { return res.status(200).send(poolMathSwgLogStatus()); } catch (err) { next(err); }
        });
        app.get('/state/poolMath/history/kinds', (req, res, next) => {
            try { return res.status(200).send(poolMathHistoryKinds()); } catch (err) { next(err); }
        });
        // PoolMath history: ?kinds=fc,ph,chem:14 (default: the kinds shown as history) &days=N (default: all archived) ->
        // { from, to, series: { <kind>: [{ t, v?, text? }] } }, times in ms, oldest first; kinds with no data are left out.
        app.get('/state/poolMath/history', (req, res, next) => {
            try {
                const kinds = typeof req.query.kinds === 'string' && req.query.kinds.trim() ? req.query.kinds.split(',').map(k => k.trim()).filter(k => k) : undefined;
                let days: number | undefined;
                if (typeof req.query.days !== 'undefined') {
                    days = parseFloat(req.query.days as string);
                    if (!Number.isFinite(days) || days <= 0) return res.status(400).send({ error: 'days must be a positive number.' });
                }
                return res.status(200).send(poolMathHistory(kinds, days));
            } catch (err) { next(err); }
        });
        // Read PoolMath now: { full: true } pulls the whole history again, otherwise the newest entries. Answers when the read is done;
        // a read within a few minutes of the last one (a day, for a full pull) answers with that one's result and fresh: false.
        app.put('/state/poolMath/refresh', async (req, res, next) => {
            try { return res.status(200).send(await requestPoolMathRefresh({ full: !!(req.body && req.body.full === true) })); }
            catch (err) { next(err); }
        });
        // this ../setChlor should really be EOL for PUT /state/chlorinator above
        app.put('/state/chlorinator/setChlor', async (req, res, next) => {
            try {
                let schlor = await sys.board.chlorinator.setChlorAsync(req.body);
                return res.status(200).send(schlor.get(true));
            } catch (err) { next(err); }
        });
        // The latest message of each kind received from the chlorinator over RS485 since njsPC
        // started (diagnostic; not persisted).
        app.get('/state/chlorinator/:id/rs485', (req, res, next) => {
            try {
                let id = parseInt(req.params.id, 10);
                let chlor = sys.chlorinators.toArray().find(c => c.id === id);
                if (typeof chlor === 'undefined') return next(new ServiceParameterError(`Cannot find a chlorinator with id ${req.params.id}`, 'chlorinator', 'id', req.params.id));
                let cstate = state.chlorinators.getItemById(id, false);
                return res.status(200).send({
                    id: id,
                    name: chlor.name,
                    lastComm: typeof cstate.lastComm === 'number' && cstate.lastComm > 0 ? new Date(cstate.lastComm).toISOString() : undefined,
                    records: ChlorinatorStateMessage.getLastReceived(id)
                });
            } catch (err) { next(err); }
        });
        app.put('/state/chlorinator/poolSetpoint', async (req, res, next) => {
            try {
                let obj = { id: req.body.id, poolSetpoint: parseInt(req.body.setPoint, 10) }
                let schlor = await sys.board.chlorinator.setChlorAsync(obj);
                return res.status(200).send(schlor.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/chlorinator/spaSetpoint', async (req, res, next) => {
            try {
                let obj = { id: req.body.id, spaSetpoint: parseInt(req.body.setPoint, 10) }
                let schlor = await sys.board.chlorinator.setChlorAsync(obj);
                return res.status(200).send(schlor.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/chlorinator/superChlorHours', async (req, res, next) => {
            try {
                let obj = { id: req.body.id, superChlorHours: parseInt(req.body.hours, 10) }
                let schlor = await sys.board.chlorinator.setChlorAsync(obj);
                return res.status(200).send(schlor.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/chlorinator/superChlorinate', async (req, res, next) => {
            try {
                let obj = { id: req.body.id, superChlorinate: utils.makeBool(req.body.superChlorinate) }
                let schlor = await sys.board.chlorinator.setChlorAsync(obj);
                return res.status(200).send(schlor.get(true));
            }
            catch (err) { next(err); }
        });
        // SWG Assist: computes (and, on confirmation, applies) a recommended SWG%
        // from the configured PoolMath share page. See controller/AutoSwgService.ts
        // for the calculation and controller/Equipment.ts's AutoSwg class for the
        // persisted settings (exposed under /config/autoSwg).
        app.get('/state/autoSwg', (req, res) => {
            return res.status(200).send(state.autoSwg.get(true));
        });
        // SWG % changes -- applied recommendations (with the inputs/outputs behind
        // each) and manual changes -- oldest first; kept for 48 months. See
        // controller/AutoSwgHistory.ts.
        app.get('/state/autoSwg/history', (req, res) => {
            return res.status(200).send(readAutoSwgHistory());
        });
        // The same history merged with PoolMath's, as a calculation would see it: FC
        // readings from PoolMath and SWG % entries from the local log plus PoolMath's
        // (a PoolMath SWG entry within an hour of a local one is left out). Each entry
        // is labeled with its source. Falls back to local-only data if PoolMath can't
        // be read (see poolMathError in the response). Water temperatures (TEMP rows) are listed too, in the units PoolMath logged.
        // Needs only the PoolMath share code (sys.autoSwg.shareCode is sys.poolMath's), so it works with SWG Assist never set up:
        // there are then no local SWG % or settings rows. The PoolMath History settings open it.
        app.get('/state/autoSwg/history/combined', async (req, res, next) => {
            try {
                let combined = await buildCombinedHistory({ shareCode: sys.autoSwg.shareCode, poolName: sys.autoSwg.poolName || undefined, gallons: sys.autoSwg.gallons }, undefined, toLocalSwgEntries(readAutoSwgHistory()), () => ({ fc: archivedFcReadings(), swg: archivedSwgEvents(), cya: archivedCyaReadings(), chlorine: archivedChlorineAdditions(), temp: archivedWaterTemps() }), refreshAutoSwgArchiveFromPage, readAutoSwgHistory().filter(r => r.source === 'settings' && Array.isArray(r.changes)).map(r => ({ ts: r.appliedAt, changes: r.changes, via: r.via })));
                return res.status(200).send(combined);
            }
            catch (err) { next(err); }
        });
        // Runs the background PoolMath history sync now (rather than at its next scheduled time)
        // and reports what it archived. PoolMath rate limits the share endpoint, so this can
        // take a minute or more when a request was made recently.
        app.post('/state/autoSwg/history/poolmath/sync', async (req, res, next) => {
            try {
                if (autoSwgArchiveRunning) throw new ServiceParameterError('A PoolMath history sync is already running.', 'autoSwg', 'sync', 'running');
                let cfg = sys.autoSwg;
                autoSwgArchiveRunning = true;
                let r;
                try { r = await syncPoolMathArchive(cfg.shareCode, cfg.poolName || undefined); }
                finally { autoSwgArchiveRunning = false; }
                state.autoSwg.archiveSyncedAt = new Date().toISOString();
                state.autoSwg.archiveCount = r.total;
                state.autoSwg.archiveOldest = r.oldest;
                state.autoSwg.archiveError = undefined;
                state.autoSwg.emitEquipmentChange();
                return res.status(200).send(r);
            }
            catch (err) {
                state.autoSwg.archiveError = err.message;
                state.autoSwg.emitEquipmentChange();
                next(err);
            }
        });
        // SWG Assist Model Bench: its routes are the Pool Assist plugin's (packages/pool-assist/src/index.ts lists them), served through the plugin host
        // (controller/plugins/PoolAssist.ts): 503 while the plugin is not loaded. GET /app/plugins/pool-assist is its status; POST .../reload reloads it.
        app.use('/state/autoSwg/bench', poolAssistHost.dispatcher('/state/autoSwg/bench'));
        // The plugin's derived conditions (air and solar fill, coverage: worked out from the conditions log), GET only (host API 1.3).
        app.use('/state/conditions/derived', poolAssistHost.dispatcher('/state/conditions/derived'));
        initPoolAssistRoutes(app);
        // How well the algorithm's projections have matched the FC readings actually measured (see
        // buildProjectionAccuracy). Reads the PoolMath share page once; ?days= sets how far back (default 120).
        app.get('/state/autoSwg/projectionAccuracy', async (req, res, next) => {
            try {
                let cfg = sys.autoSwg;
                if (!cfg.shareCode) throw new ServiceParameterError('SWG Assist is not configured: shareCode is required.', 'autoSwg', 'shareCode', cfg.shareCode);
                let days = parseInt(String(req.query.days), 10);
                days = isNaN(days) ? 365 : Math.max(14, Math.min(540, days));
                // The same inputs a normal calculation uses (see runAutoSwgRecommendation).
                let report = await buildProjectionAccuracy(autoSwgReportParams(cfg), { lookbackDays: days, localSwgEntries: toLocalSwgEntries(readAutoSwgHistory()), historyRecords: readAutoSwgHistory(), tuningChangedAt: cfg.tuningChangedAt, archive: autoSwgArchiveForReports() });
                return res.status(200).send(report);
            }
            catch (err) { next(err); }
        });
        // Scores alternative settings (averaging window, daylight weighting, chlorine credit, anomaly
        // tolerance) on the same readings as the current ones (see buildWhatIfSweep). ?days= sets how
        // far back (default 365). Takes a few seconds; it yields to the rest of njsPC as it goes.
        app.get('/state/autoSwg/projectionAccuracy/whatIf', async (req, res, next) => {
            try {
                let cfg = sys.autoSwg;
                if (!cfg.shareCode) throw new ServiceParameterError('SWG Assist is not configured: shareCode is required.', 'autoSwg', 'shareCode', cfg.shareCode);
                let days = parseInt(String(req.query.days), 10);
                days = isNaN(days) ? 365 : Math.max(14, Math.min(540, days));
                let sweep = await buildWhatIfSweep(autoSwgReportParams(cfg), { lookbackDays: days, localSwgEntries: toLocalSwgEntries(readAutoSwgHistory()), archive: autoSwgArchiveForReports() });
                return res.status(200).send(sweep);
            }
            catch (err) { next(err); }
        });
        // One guided recommendation from the saved settings and the FC history (see buildTune): the accuracy and
        // what-if reports boiled down to a single change, or "your settings look good".
        // Only one Tune runs at a time: a request while one is running (a refresh, a retry, a second click, or auto tune) waits for that run and gets
        // its result. With ?join=1 it only waits for a run already going (a page opened while one runs) and answers 204 if there is none.
        app.get('/state/autoSwg/tune', async (req, res, next) => {
            try {
                let cfg = sys.autoSwg;
                if (String(req.query.join) === '1' && !autoSwgTuneRun.running) return res.status(204).send();
                if (!autoSwgTuneRun.running && !cfg.shareCode) throw new ServiceParameterError('SWG Assist is not configured: shareCode is required.', 'autoSwg', 'shareCode', cfg.shareCode);
                let tune = await startAutoSwgTune('manual').promise;
                return res.status(200).send(tune);
            }
            catch (err) { next(err); }
        });
        // Is another Tune worth it yet? Answered from what is stored locally (no PoolMath request): when Tune last
        // ran, how many FC readings have arrived since (from the archive, which every PoolMath read keeps current),
        // and whether the tuning settings were changed by hand since -- which would make tuning again worthwhile.
        // Also says whether a Tune is running now, since when, who started it and how far it is (running, startedAt, by, phase, done, total).
        // ?run=1 answers only that, without reading the archive, for a page that polls while a Tune runs.
        app.get('/state/autoSwg/tune/status', (req, res, next) => {
            try {
                if (String(req.query.run) === '1') return res.status(200).send(autoSwgTuneRun.status());
                return res.status(200).send(Object.assign(autoSwgTuneStatus(sys.autoSwg), autoSwgTuneRun.status()));
            }
            catch (err) { next(err); }
        });
        // The recent Tune runs, newest first.
        app.get('/state/autoSwg/tune/history', (req, res, next) => {
            try { return res.status(200).send(readTuneHistory().slice().reverse()); }
            catch (err) { next(err); }
        });
        app.post('/state/autoSwg/recommend', async (req, res, next) => {
            try {
                let skipped = await runAutoSwgRecommendation('new');
                await applyIfAutoApplyEnabled(skipped, 'check-now');
                benchCheck();
                return res.status(200).send(autoSwgResponse(skipped));
            }
            catch (err) {
                state.autoSwg.error = err.message;
                state.autoSwg.pending = false;
                state.autoSwg.emitEquipmentChange();
                next(err);
            }
        });
        // Re-runs the calculation against the SAME target FC/date an already-applied
        // recommendation committed to (not today's configured target days, which would just
        // restart the countdown), using fresh PoolMath data -- lets a glide-to-target
        // already in progress be corrected mid-flight instead of waiting out a stale
        // estimate until the original deadline arrives. Used when Auto-Apply is off (with
        // Auto-Apply on, /refreshAndApply below decides between this and a new target).
        app.post('/state/autoSwg/refine', async (req, res, next) => {
            try {
                let skipped = await runAutoSwgRecommendation('refine');
                await applyIfAutoApplyEnabled(skipped, 'refine');
                benchCheck();
                return res.status(200).send(autoSwgResponse(skipped));
            }
            catch (err) {
                state.autoSwg.error = err.message;
                state.autoSwg.pending = false;
                state.autoSwg.emitEquipmentChange();
                next(err);
            }
        });
        // The single button shown while Auto-Apply is on: refreshes the % against the
        // in-flight target and deadline if the projected FC is within the configured
        // new-target-date threshold of the target FC, otherwise starts a new target (new
        // deadline) the way Check Now does -- and applies the result either way.
        app.post('/state/autoSwg/refreshAndApply', async (req, res, next) => {
            try {
                if (!sys.autoSwg.automationAvailable) throw new ServiceParameterError('Auto-Apply is not available. Use Check Now and apply the recommendation yourself.', 'autoSwg', 'autoApplyEnabled', false);
                let skipped = await runAutoSwgRecommendation('auto');
                await applyIfAutoApplyEnabled(skipped, 'refresh-and-apply');
                benchCheck();
                return res.status(200).send(autoSwgResponse(skipped));
            }
            catch (err) {
                state.autoSwg.error = err.message;
                state.autoSwg.pending = false;
                state.autoSwg.emitEquipmentChange();
                next(err);
            }
        });
        app.put('/state/autoSwg/apply', async (req, res, next) => {
            try {
                let pctOverride = typeof req.body.poolSetpoint !== 'undefined' ? parseInt(req.body.poolSetpoint, 10) : undefined;
                let schlor = await applyAutoSwgRecommendation(false, pctOverride);
                benchCheck();
                return res.status(200).send({ chlorinator: schlor.get(true), autoSwg: state.autoSwg.get(true) });
            }
            catch (err) { next(err); }
        });
        // Dismisses the red "automatic change exceeded threshold" banner: you have seen the change an automatic check made. Nothing else changes.
        app.put('/state/autoSwg/acknowledge', (req, res) => {
            state.autoSwg.lastAutoApplyLargeChange = false;
            state.autoSwg.emitEquipmentChange();
            return res.status(200).send(state.autoSwg.get(true));
        });
        // Dismisses the "njsPC was not running" notice (all of them, or the one whose alert id is in the body) so the dashboard stops showing it. The outage
        // itself stays: the calculation counts it and the history records it. Applying a result you asked for does the same.
        app.put('/state/autoSwg/dismissOutages', (req, res) => {
            dismissAutoSwgOutages(req.body && typeof req.body.id === 'string' ? req.body.id : undefined);
            return res.status(200).send(state.autoSwg.get(true));
        });
        // Dismisses the current Check Now result without applying it. Clears every field
        // /recommend sets (see clearAutoSwgCalculation) rather than just `pending` -- otherwise
        // the next load would still see lastCheckedAt newer than lastAppliedAt and show the
        // "cancelled" calculation right back again as if it were a fresh, not-yet-applied one.
        // What was actually applied (lastApplied*) and any pending step (step*) are untouched.
        app.put('/state/autoSwg/cancel', (req, res) => {
            clearAutoSwgCalculation();
            state.autoSwg.emitEquipmentChange();
            return res.status(200).send(state.autoSwg.get(true));
        });
        app.put('/state/cancelDelay', async (req, res, next) => {
            try {
                let delay = await sys.board.system.cancelDelay();
                return res.status(200).send(delay);
            }
            catch (err) { next(err); }
        });
        app.put('/state/manualOperationPriority', async (req, res, next) => {
            try {
                let cstate = await sys.board.system.setManualOperationPriority(parseInt(req.body.id, 10));
                return res.status(200).send(cstate.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/runCommand', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync(req.body);
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/colorSync', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorsync' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/colorSet', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorset' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/colorSwim', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorswim' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/colorHold', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorhold' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/colorRecall', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'colorrecall' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/lightGroup/:id/lightThumper', async (req, res, next) => {
            try {
                let sgroup = await sys.board.circuits.runLightGroupCommandAsync({ id: parseInt(req.params.id, 10), command: 'lightthumper' });
                return res.status(200).send(sgroup.get(true));
            }
            catch (err) { next(err); }
        });
        app.put('/state/panelMode', async (req, res, next) => {
            try {
                await sys.board.system.setPanelModeAsync(req.body);
                return res.status(200).send(state.controllerState);
            } catch (err) { next(err); }
        });
        app.put('/state/toggleServiceMode', async (req, res, next) => {
            try {
                let data = extend({}, req.body);
                if (state.mode === 0) {
                    if (typeof data.timeout !== 'undefined' && !isNaN(data.timeout)) data.mode = 'timeout';
                    else data.mode = 'service';
                    await sys.board.system.setPanelModeAsync(req.body);
                }
                else sys.board.system.setPanelModeAsync({ mode: 'auto' });
                return res.status(200).send(state.controllerState);
            } catch (err) { next(err); }
        });
        // The condition of the computer njsPC runs on (see SystemStatus.ts). GET /state/system?history=false leaves the recent samples out;
        // GET /state/system/log?days=7 is the longer record with the periods the power and heat flags were on.
        systemStatus.start(() => config.getSection('systemStatus'));
        app.get('/state/system', (req, res, next) => {
            try { return res.status(200).send(systemStatus.get(req.query.history !== 'false')); }
            catch (err) { next(err); }
        });
        app.get('/state/system/log', async (req, res, next) => {
            try { return res.status(200).send(await systemStatus.readLog(parseFloat(req.query.days as string))); }
            catch (err) { next(err); }
        });
        // The electricity a relay driven pump uses, from the time at each speed and the watts set for it (see PumpPower.ts).
        // GET /state/pumpPower?range=day|week|month|year
        pumpPower.start(() => config.getSection('pumpPower'), (val) => config.setSection('pumpPower', val));
        app.get('/state/pumpPower', (req, res, next) => {
            try {
                const range = ['day', 'week', 'month', 'year'].indexOf(req.query.range as string) >= 0 ? req.query.range as any : 'week';
                return res.status(200).send(pumpPower.report(range));
            } catch (err) { next(err); }
        });
        app.get('/state/emitAll', (req, res) => {
            res.status(200).send(state.emitAllEquipmentChanges());
        });
        app.put('/state/cancelDelay', async (req, res, next) => {
            try {
                let result = await (sys.board as any).cancelDelay();
                return res.status(200).send(result);
            } catch (err) { next(err); }
        });
        app.get('/state/:section', (req, res) => {
            res.status(200).send(state.getState(req.params.section));
        });
    }
}

