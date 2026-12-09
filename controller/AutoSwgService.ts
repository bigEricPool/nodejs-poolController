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

// AutoSwg is the internal name of SWG Assist. The class and file names, the `autoSwg` config key, the data/autoSwg*.json(l) files,
// the /config/autoSwg and /state/autoSwg routes, the 'autoSwg' socket event and the browser storage keys keep the old name on purpose, so stored
// settings and history need no migration. Text the user sees says SWG Assist.
//
// AutoSwgService -- reads a PoolMath (troublefreepool.com) shared pool page and
// computes a recommended salt-water-chlorinator (SWG) duty-cycle percentage.
//
// This is a TypeScript port of swg_percent_calcv5.py (see the "Automated SWG
// Settings" project for the reference implementation and full method writeup).
// It intentionally has no third-party dependencies (no HTML-parsing library,
// no date/timezone library) to match this codebase's existing minimal-dependency
// style (see config/VersionCheck.ts for the same raw-https-request pattern).
//
// METHOD (see swg_percent_calcv5.py's module docstring for the full derivation):
// Each SWG log entry's "X ppm FC" figure is PoolMath's own estimate of how much
// FC the cell would add over a full 24-hour day at that runtime/%. That rate is
// treated as a step function of time, in effect from that entry's timestamp
// until the next SWG entry's timestamp. For each pair of consecutive FC test
// readings (t1,fc1)->(t2,fc2): generated_ppm = integral of the SWG rate over
// [t1,t2]; consumed_ppm = generated_ppm - (fc2-fc1); consumed_ppm_per_day =
// consumed_ppm / (t2-t1 in days). The running N-day figure is time-weighted
// over the last N days, ending at calculation time (clipping any interval that
// only partially overlaps) and divided by the days actually spanned by
// consecutive FC readings. If that window holds fewer than 3 FC readings it is
// extended back to the third-most-recent reading, and the summary line says so.
//
// SWG log entries come from two places: PoolMath's log and the local SWG % change
// log (applied recommendations and manual setpoint changes; see AutoSwgHistory.ts).
// The local log takes precedence: a PoolMath SWG entry within an hour of a local
// entry is ignored, while PoolMath entries with no local counterpart are used.

import * as https from 'https';
import { logger } from '../logger/Logger';
import { BAND_RELEASE_PPM, BAND_STALE_DAYS, bandDecision } from './SwgAssistBand';
import { noteShareRequest } from './PoolMathArchive';
import type { BandDecision } from './SwgAssistBand';
import { readSuperChlorRuns } from './AutoSwgSuperChlor';
import type { SuperChlorRun } from './AutoSwgSuperChlor';
import { cycleGenerationPpm, readFaultHours, readPowerEvents } from './AutoSwgCycleCount';
import type { PowerEvent } from './ChlorinatorUsage';
import { sameReading, ShadowFetch, ShadowResult } from './SwgAssistShadow';
import { BuiltInNumbers, EstimateChoice } from './SwgAssistEstimator';
import { ANOMALY_TOLERANCE_PPM, anomalyToleranceOf, chlorineAdditionPpm, chlorineCreditBetween, creditsChlorine, knownBy, testIntervals } from './SwgAssistTests';
import type { CleanTest, TestInterval } from './SwgAssistTests';
import { cleanTestSet } from './SwgAssistTests';
import type { EstimateGeneration, EstimateTrust } from './plugins/HostApi';

// How old the newest FC reading can be before the result says its projection is mostly
// extrapolation.
const STALE_FC_DAYS = 3;
// The suggested Trip Maintenance Multiplier (AutoSwgResult.awayBasis): how far back to look for the highest running average, and the margin on top of it. 30 days, no margin (user, 2026-11-14): 60 days reached the summer burn (1.80 ppm/day against 0.54) and suggested the cap of 3.
const AWAY_SUGGEST_LOOKBACK_DAYS = 30;
const AWAY_SUGGEST_MARGIN = 0;

// Default for params.fcAnomalyTolerancePpm: an FC rise that the SWG output and logged additions fall
// short of explaining by more than this many ppm (a test varies by about a ppm) marks the interval
// as suspect: an unlogged chlorine addition, a mistyped reading, or a missing SWG % entry. Such
// intervals are left out of the average. 0 turns the check off. (SwgAssistTests.ts, with the rest of the test cleaning.)

// How far apart (as a fraction) njsPC's SWG rating and the rating PoolMath's recent SWG entries imply
// can be before the calculation warns.
const SWG_RATING_TOLERANCE = 0.15;

// The range shown for what the next FC test is likely to read (AutoSwgResult.projectedFcRange). Its half-width is the 90th
// percentile of how far the projection missed the FC readings that followed it over the last FC_RANGE_LOOKBACK_DAYS, each interval
// projected walk-forward (with the average and weighting a calculation would have used then, see computeRecommendation), so it
// includes the variation of the test itself and of real day-to-day consumption. A small term grows it with the age of the last
// reading. The percentile is taken from the misses themselves rather than from z times their standard deviation: the misses have
// heavy tails (a few 3 ppm misses among many under 1), so 1.97 standard deviations held about 93-100% of the time on the pool this
// was built on, not the 90% the card states. FC_RANGE_Z still scales the default spread and the growth term. With fewer than
// FC_RANGE_MIN_INTERVALS intervals to measure it from, FC_RANGE_DEFAULT_SD is used.
const FC_RANGE_LOOKBACK_DAYS = 90;
const FC_RANGE_MIN_INTERVALS = 6;
const FC_RANGE_DEFAULT_SD = 1.8;
const FC_RANGE_GROWTH_PPM_PER_DAY = 0.1;
const FC_RANGE_Z = 1.97;
const FC_RANGE_QUANTILE = 0.9;

// The half-width of the range for the next test from the walk-forward misses (projected minus measured) and the age of the last reading
// in days. baseHalfWidth is the 90th percentile of |miss| (interpolated between the nearest ranks), or FC_RANGE_Z x FC_RANGE_DEFAULT_SD
// when there are too few misses; the growth term is added in quadrature. sd is the root mean square miss combined with the growth, for
// reference.
export function fcRangeHalfWidth(misses: number[], elapsedDays: number): { halfWidth: number; baseHalfWidth: number; sd: number; basis: 'history' | 'default' } {
    const growth = FC_RANGE_GROWTH_PPM_PER_DAY * Math.max(0, elapsedDays);
    const history = misses.length >= FC_RANGE_MIN_INTERVALS;
    let base: number, baseSd: number;
    if (history) {
        const abs = misses.map(m => Math.abs(m)).sort((a, b) => a - b);
        const k = (abs.length - 1) * FC_RANGE_QUANTILE, lo = Math.floor(k), hi = Math.ceil(k);
        base = abs[lo] + (abs[hi] - abs[lo]) * (k - lo);
        baseSd = Math.sqrt(misses.reduce((a, m) => a + m * m, 0) / misses.length);
    }
    else { base = FC_RANGE_Z * FC_RANGE_DEFAULT_SD; baseSd = FC_RANGE_DEFAULT_SD; }
    return { halfWidth: Math.sqrt(base * base + Math.pow(FC_RANGE_Z * growth, 2)), baseHalfWidth: base, sd: Math.sqrt(baseSd * baseSd + growth * growth), basis: history ? 'history' : 'default' };
}

// The most the target is ever raised by (see AutoSwgParams.overshootPpmPerDay and AutoSwgResult.targetMarginPpm).
const OVERSHOOT_MARGIN_CAP_PPM = 1;

// The storm response (params.storm): the share of a salt drop that is taken as noise in the chlorinator's reading (it reports in steps of 50 to 100 ppm,
// about 1.7% to 3.3% at 3000 ppm) and so is not counted as dilution, and the smallest FC loss worth acting on.
const STORM_SALT_NOISE_PCT = 0.02;
const STORM_MIN_LOSS_PPM = 0.2;
// An outage (njsPC not running, so the pool equipment was off) only counts once the chlorine the SWG would have made in its run window during it is
// at least this much; shorter ones are within the noise of the readings.
const OUTAGE_MIN_LOSS_PPM = 0.3;

// The water temperature adjustment of the burn rate (params.burnTempAdjust): a line fitted to the interval burn rates in the
// window against the water temperature, used only with this many intervals that have a temperature at both ends and a slope this
// many standard errors from zero, and never moving the burn by more than this fraction of itself.
const BURN_TEMP_MIN_INTERVALS = 8;
const BURN_TEMP_MIN_T = 2;
const BURN_TEMP_MAX_ADJUST = 0.15;   // the temperature adjustment may move the burn by at most this share of it (a fit on a few weeks can mistake sunny days for warm water)

// Short non-cryptographic fingerprint of a string (djb2), used to tell whether the data a
// calculation read has changed.
function hashString(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}

// The weight on the modelled FC change when the last reading is `days` old: `base` up to `start` days, falling
// linearly to 0 at `end` days (end <= 0, or not past start, means no taper). The model is useful between
// nearby tests and hurts across long gaps, where weather and anything unlogged have had time to matter.
export function projectionWeight(base: number, days: number, start: number, end: number): number {
    const b = Math.max(0, Math.min(1, base));
    if (!(end > 0) || !(end > start)) return b;
    if (days <= start) return b;
    if (days >= end) return 0;
    return b * (end - days) / (end - start);
}

// When the projected FC reaches `level` ppm with no more chlorine made from `now` on (the SWG held at 0%): the first hour from now at which the projection, worked out as a
// calculation does (the last reading plus the weighted modelled change, with the same day-equivalents and taper), is at or under it. Undefined when it does not within
// `maxDays` (default 30), for example when the taper has stopped crediting any consumption.
export function coastReachTime(o: { now: Date; lastFcTs: Date; lastFcValue: number; generated: number; added: number; avgPerDay: number; baseWeight: number; taperStart: number; taperEnd: number;
    level: number; dayEq: (a: Date, b: Date) => number; maxDays?: number }): Date | undefined {
    const maxHours = Math.round((typeof o.maxDays === 'number' ? o.maxDays : 30) * 24);
    for (let h = 0; h <= maxHours; h++) {
        const t = new Date(o.now.getTime() + h * 3600000);
        const elapsed = (t.getTime() - o.lastFcTs.getTime()) / 86400000;
        const w = projectionWeight(o.baseWeight, elapsed, o.taperStart, o.taperEnd);
        const proj = o.lastFcValue + w * (o.generated - o.avgPerDay * o.dayEq(o.lastFcTs, t)) + o.added;
        if (proj <= o.level) return t;
    }
    return undefined;
}

export interface AutoSwgParams {
    shareCode: string;
    poolName?: string;
    gallons: number;
    swgLbsPerDay: number;
    swgStartTime: string; // e.g. '07:00' or '7am'
    swgStopTime: string;  // e.g. '19:00' or '7pm'
    timezone: string;     // IANA zone name, e.g. 'America/New_York'
    windowDays: number;   // running-average window, e.g. 14
    // The configured target for a NEW target: reach targetFc by the time the SWG has run targetPeriodsAbove run periods (one period is one run window of the SWG,
    // counted in on-time only, so the off hours in between do not count) if the projected current FC is above it, or targetPeriodsBelow periods if it's at or below it --
    // coming down from above and building back up from below are different jobs and needn't take the same time. Half periods are allowed (0.5 at least).
    targetFc: number;
    targetPeriodsAbove: number;
    targetPeriodsBelow: number;
    // Away protection, for the explanation: while it is on, the Target FC is the vacation target (and goes back to originalTargetFc when it ends); for a few days
    // after it ended, what ending it did.
    // maintMultiplier (1 to 3; 0 or unset = off): while Away protection is on, the % is the maintenance % as of the newest FC reading times this, held flat, plus
    // the storm and outage extra (within storm.maxExtraPct); the glide to the vacation target is not used. See awayFlat in the result.
    away?: { active: boolean; normalTargetFc?: number; normalTargetText?: string; endedNote?: string; maintMultiplier?: number };
    // Range control (see SwgAssistBand.ts): when set, the % keeps FC between `low` and `high` instead of steering to `targetFc`, which is then only the middle of the range.
    // Not used while Away protection is on. `coasting` is the state the last applied decision left (FC above the range, SWG held at 0%).
    band?: { low: number; high: number; trim?: number; biasPerDay?: number; guardPerDay?: number; guardCap?: number; boostPeriods?: number; coasting?: boolean; peakCap?: boolean; integral?: number; scaledBias?: boolean; highHoldDays?: number };
    // An already-committed target (a previous apply's FC and deadline) to stay on course
    // for instead of starting a new one, as long as the projected FC is within strayPpm of
    // targetFc. Infinity always stays on course (an explicit refresh); a finite value lets
    // an FC that has wandered further than that from the target abandon the old deadline
    // and start fresh. The deadline must still be ahead.
    inFlight?: { targetFc: number; targetDate: Date; strayPpm: number };
    // Today's sunrise and sunset as wall-clock times in `timezone` (like swgStartTime). With
    // them, the partial day between FC readings (and since the last one) is weighted by how
    // much of the day's chlorine loss falls in daylight vs. night rather than by the clock
    // alone. Omit either and time is counted by the clock, as before.
    // Credit liquid chlorine additions logged in PoolMath as FC added (default true): an addition
    // between two FC readings raises the second reading without the SWG having done it, so
    // without the credit the consumption between them is understated.
    creditChlorineAdditions?: boolean;
    // Run the calculation as of this moment instead of now, using only the data logged up to then
    // (see buildProjectionAccuracy). Omit for a normal calculation.
    asOf?: Date;
    // What was KNOWN, kept apart from the moment calculated: with dataAsOf set, only the FC readings, CYA and water temperatures logged by then count, while the
    // SWG record and the liquid chlorine additions still count up to the calculation time (asOf, or now). That gives what an earlier calculation expected the FC to be
    // at a later time -- the projection before a refresh changed it (see AutoSwgProjection.ts). Omit for a normal calculation.
    dataAsOf?: Date;
    // How many ppm of FC rise beyond what the SWG output and logged additions explain marks an
    // interval as suspect and leaves it out of the average (default 2; 0 = don't check).
    fcAnomalyTolerancePpm?: number;
    // How much of the modelled FC change since the last reading (SWG output minus consumption) to apply when
    // projecting the current FC, 0 to 1 (default 1 = all of it; 0 = start from the last reading unchanged).
    // Between tests FC moves less than the model expects, so a weight below 1 often predicts better (see
    // buildProjectionAccuracy, which suggests one from the history). Liquid chlorine logged since the
    // reading is always added in full -- it is known, not modelled.
    projectionWeight?: number;
    // Gap-aware taper of that weight: full weight until the last reading is projectionTaperStartDays old
    // (default 3), then falling to 0 at projectionTaperEndDays (default 0 = no taper).
    projectionTaperStartDays?: number;
    projectionTaperEndDays?: number;
    // Aim this many ppm above the target for each day since the last FC reading (never more than OVERSHOOT_MARGIN_CAP_PPM), when working
    // out the % that reaches it: an old reading is a less certain starting point, and FC a little high is the safer miss. 0 = aim at the
    // target itself. It does not change the maintenance %, the target date or the projection.
    overshootPpmPerDay?: number;
    // Adjust the burn rate for the water temperature (see BURN_TEMP_MIN_INTERVALS). Off unless set; the what-if sweep scores it.
    burnTempAdjust?: boolean;
    // Aim so FC stays at or above the target until the SWG starts again (the overnight low), not only at the deadline (default on). See troughAddPpm.
    troughFloor?: boolean;
    // How much chlorine the pool uses at night compared with the same hour of daylight (default 0.5, the usual figure for a well-kept pool). It sets the share of a
    // day's consumption that falls in daylight, used to weight the part of a day between readings and the hours up to a deadline. Ignored when daytimeSharePct is set.
    nightBurnRatio?: number;
    // The super chlorinate runs (see AutoSwgSuperChlor.ts). Read from data/chlorinatorSuperChlorLog.jsonl when not given; tests pass their own. Never recorded
    // in the history's inputs.
    superChlorRuns?: SuperChlorRun[];
    // The chlorinator's cycle settings (from its configuration, not an SWG Assist setting). With cycleHours above 0, the hours the power log covers are
    // credited with what the cell really made, counted by its cycles from the power events (see AutoSwgCycleCount.ts), instead of the % over the run
    // window. Omitted, or cycleHours 0: the run window throughout.
    chlorCycle?: { id?: number; cycleHours: number; restartsOnPower: boolean; burstFirst: boolean };
    // The shadow model's control input (SwgAssistShadow.ts), live checks only: worked out beside the applied %, never in place of it.
    shadow?: ShadowFetch;
    // The shadow model asked the way the active model is (live checks only): fitted now, from the newest test, once the calculation knows it. When given,
    // it takes the place of shadow. 2026-12-08: read from the line of the last check, the shadow was 8 to 12 hours old at every scheduled check and
    // fell back each time; it never changes the applied % either way.
    shadowEstimator?: (b: BuiltInNumbers) => Promise<ShadowFetch>;
    // The active model (SwgAssistEstimator.ts), live checks only: asked for the FC now and the burn once the newest test is known; what it gives takes
    // the place of the built-in numbers for every decision. Not recorded in the history's inputs.
    estimator?: (b: BuiltInNumbers) => Promise<EstimateChoice>;
    // The chlorinator's power events. Read from data/chlorinatorPowerLog.jsonl when not given; tests pass their own. Never recorded in the history's inputs.
    powerEvents?: PowerEvent[];
    // The starts (ms) of the clock hours in which the cell reported a fault (CELL_FAULT, see AutoSwgCycleCount.ts): their conduction is not credited. Read
    // from data/chlorinatorOutputLog.jsonl when not given and powerEvents is not given either (tests that pass their power events pass these too, or none).
    // Never recorded in the history's inputs.
    faultHours?: number[];
    // Called with the burn intervals (between consecutive FC readings) as calculated, for reports and tests. Never recorded in the history's inputs.
    onIntervals?: (rows: { t1: Date; t2: Date; gen: number; added: number; rise: number; days: number; perDay: number; suspect: boolean }[]) => void;
    // A recent fall in the chlorinator's own salt reading (see AutoSwgSaltHistory.recentDrop). Only noted in the result (saltNote); the
    // calculation is not adjusted for it.
    saltDrop?: { fromPpm: number; toPpm: number; pct: number; fromAt: string; toAt: string; addedPpm?: number };
    // The fall in salt the storm response may act on: recentDrop with the earlier level taken only from the time of the last FC reading on, since
    // dilution before that reading is already in it. When the key is present (even undefined) only this is used for the storm response; without the
    // key, saltDrop is used only if its earlier level is from after the last FC reading. stormSaltSince is the reading time it was found for.
    stormSaltDrop?: { fromPpm: number; toPpm: number; pct: number; fromAt: string; toAt: string; addedPpm?: number };
    stormSaltSince?: string;
    // The storm response: when the last FC reading is STALE_FC_DAYS or more old and the salt reading has fallen (dilution by rain or a water change),
    // the projected FC is lowered by the dilution it implies, so the % that brings FC back to the target is a little higher. `apply` false only
    // reports the estimate. maxExtraPct is how many points the storm or outage may add to the % that the plan would have used without it (the glide
    // to a target you set is not limited by it). A lower projection can only raise the %, never lower it, and changes nothing when FC is still
    // projected above the target.
    storm?: { apply: boolean; maxExtraPct: number };
    // Times njsPC was not running (the pool equipment was off), recent enough to still matter. With a stale last FC reading, the chlorine the SWG would
    // have made in its run window during them, at the % that was set, is taken off the projected FC like dilution (and within the same cap), but only when
    // it comes to OUTAGE_MIN_LOSS_PPM or more. Given only when the storm response is on.
    outages?: { from: string; to: string }[];
    sunriseTime?: string;
    sunsetTime?: string;
    // Share (percent) of a day's FC consumption that happens in daylight. 0 or omitted =
    // estimate it from the day length with the parabolic model (see parabolicDaytimeShare).
    daytimeSharePct?: number;
    // Belief mode (autoSwg.beliefMode): 'hedges' (default, today's projection) or 'uncertainty' (not in this build: it falls back to 'hedges').
    beliefMode?: AutoSwgBeliefMode;
    // Output factor (autoSwg.outputFactor): the SWG's real output as a share of its rating; default 1. Used only within OUTPUT_FACTOR_LIMITS.
    outputFactor?: number;
}

export interface AutoSwgResult {
    currentPct: number;              // most recent logged SWG %, for comparison
    recommendedPct: number;          // recommended duty cycle to match ongoing demand
    recommendedPctForTarget: number; // recommended duty cycle to hit targetFc in targetDays
    avgConsumptionPpmPerDay: number;
    avgConsumptionSummary: string;   // human-readable form of avgConsumptionPpmPerDay, e.g. for a dashboard tile
    avgWindowStart: string;          // ISO start of the running-average window actually used (after any extension)
    avgWindowEnd: string;            // ISO end of that window (calculation time)
    avgWindowExtended: boolean;      // true if the window was extended back to include MIN_FC_READINGS_IN_WINDOW readings
    projectedCurrentFc: number;
    bandMode?: 'coast' | 'boost' | 'hold';   // range control only: what it did (held the maintenance %, boosted toward the middle, or held the SWG at 0% above the range)
    bandCoasting?: boolean;                  // range control only: the coasting state to keep for the next decision
    bandReachAt?: string;                    // range control, held at 0% above the range: ISO time the projection reaches the release level (the top less BAND_RELEASE_PPM) with no more chlorine made; absent when it does not within 30 days
    // Away protection with the Trip Maintenance Multiplier: the maintenance % as of the newest FC reading (and the burn behind it), the multiplier, the flat %
    // (maintenance x multiplier, rounded) and the storm or outage extra on top of it. recommendedPctForTarget is basePct + extraPct (at most 100).
    awayFlat?: { maintenancePct: number; burnPpmPerDay: number; multiplier: number; basePct: number; extraPct: number; asOf: string };
    // On every check: the burn and maintenance % (one decimal) as of the newest FC reading (asOf), and the suggested Trip Maintenance Multiplier with the
    // highest running average over the last AWAY_SUGGEST_LOOKBACK_DAYS days (peakBurnPpmPerDay, at the reading peakAt) it came from.
    awayBasis?: { burnPpmPerDay: number; maintenancePct: number; asOf: string; peakBurnPpmPerDay: number; peakAt: string; suggestedMultiplier: number };
    shadow?: ShadowResult;                   // what the shadow model would have set (only when params.shadow or params.shadowEstimator was given)
    control?: AutoSwgControl;                // which model's numbers drove this check (only when params.estimator was given)
    bandStaleAt?: string;                    // the same: ISO time the last reading is BAND_STALE_DAYS old (highHoldDays after a test above the range), when the hold ends whatever the projection says
    bandStepAt?: string;                     // the same: ISO time for the step to the maintenance % if no check runs before it: when the projection (the active model's line, else the
                                             // built-in) falls to the top of the range, at the latest bandStaleAt
    fcModelChange: number;           // the modelled FC change since the last reading, before weighting (generated minus consumed)
    fcAdded: number;                 // liquid chlorine added since the last reading (ppm), with what super chlorinate made over the SWG entries
    // Each super chlorinate run the calculation credited (from the averaging window on): its span, the hours at 100%, what the cell made in them (fullPpm)
    // and what was credited on top of the SWG entries for that span (creditPpm).
    superChlor?: { start: string; end?: string; poweredHours: number; fullPpm: number; creditPpm: number; inProgress: boolean }[];
    // The cycle count (see AutoSwgCycleCount.ts), from the averaging window or the start of the power log, whichever is later: from when, what the cycles made
    // (cyclePpm) and what the % over the run window would have credited for the same time (windowPpm).
    cycleCount?: { since: string; cyclePpm: number; windowPpm: number };
    projectionWeight: number;       // the weight applied to the modelled change
    // Where the next FC test is likely to read (about 90%): the projection plus or minus how far it has recently missed. See FC_RANGE_Z.
    projectedFcRange: { low: number; high: number; sd: number; halfWidth?: number; basis: 'history' | 'default'; intervals: number };   // halfWidth: the projection to low/high (before low is held at 0); sd: root mean square miss with the growth, for reference
    targetMarginPpm: number;         // how far above the target the % for the target was aimed (0 = at the target itself); see AutoSwgParams.overshootPpmPerDay
    burnTempNote?: string;           // set when the water temperature adjustment was asked for: what it did or why it did nothing
    saltNote?: string;               // set when the chlorinator's salt reading fell noticeably (dilution by rain or a water change); informational, nothing is adjusted unless stormApplied
    stormApplied?: boolean;          // the projected FC was lowered for the dilution (the storm response acted) -- see AutoSwgParams.storm
    runHoursInPeriod?: number;       // the SWG run-window hours that fall between now and the target date
    periodDayEquivalents?: number;   // consumption between now and the target date, in days' worth (the night counts for less)
    troughAddPpm?: number;           // ppm added to the aim at the deadline so FC does not fall below the target before the SWG next starts (0 when it was not needed)
    stormLossPpm?: number;           // how much FC the storm and outage correction took off the projection (0 when it did not act)
    projectedFcBeforeStorm?: number; // the projected FC without that correction, so the next FC test can be scored against both
    // What recommendedPctForTarget was actually aimed at: a new target (today's configured
    // FC, reached in the above/below window that applied) or, if `refreshed`, the
    // in-flight one (its original FC and deadline, unchanged).
    targetFcUsed: number;
    targetDateUsed: string;          // ISO
    targetDaysUsed: number;          // days from calculation time until targetDateUsed
    refreshed: boolean;              // true if it stayed on course for params.inFlight rather than starting a new target
    targetStrayPpm: number;          // how far the projected FC was from the target FC (the distance compared with the threshold)
    targetThresholdPpm?: number;     // the new-target-date threshold it was compared with; unset when there was no in-flight target to compare
    targetWarning?: string;          // set when even 100% can't reach targetFc within the window (the % above is capped at 100)
    targetDateExtended?: boolean;    // true when the deadline was moved out to when consumption alone reaches the target (see targetInfo)
    targetInfo?: string;             // set when FC is so far above targetFc that consumption alone (SWG at 0%) won't bring it down by targetDateUsed -- informational, not a problem
    ratingNote?: string;             // set when PoolMath's recent SWG entries imply a rated output that disagrees with swgLbsPerDay
    fcAnomalyNote?: string;          // set when intervals in the averaging window were left out for an FC rise the SWG and logged additions can't explain
    dataKey: string;                 // fingerprint of the PoolMath data (FC readings, additions, SWG entries) this calculation used
    staleFcNote?: string;            // set when the last FC reading is STALE_FC_DAYS or more old
    mostRecentFc?: { value: number; ts: string };
    mostRecentCya?: { value: number; ts: string };
    mostRecentSwg?: { ppmPerDay: number; hrs: number; pct: number; ts: string; source: SwgSource };
    // The parameters this result was computed from, with targetFc/targetDays being what was
    // actually aimed at (also what the history export reads).
    inputs: Omit<AutoSwgParams, 'inFlight'> & { targetDays: number };
    swgCapacityPpmPerDay: number;    // ppm/day at 100% duty cycle over swgRunHours
    swgRunHours: number;             // length of the daily run window used
    localSwgEntriesUsed: number;     // entries from the local SWG % change log that fed the calculation
    poolMathSwgEntriesReplaced: number; // PoolMath SWG entries ignored because a local entry was within an hour
    rationale: string[];
    belief?: AutoSwgBeliefRecord;            // FC now as belief gave it (before the storm and outage response), and the belief mode that drove it
    generation?: AutoSwgGenerationRecord;    // the SWG output this check used (ppm per hour at 100%), with the output factor and where it came from
}

// A past SWG % change (an applied recommendation or a manual change), as recorded
// in the local history log (see AutoSwgHistory.ts). Shaped like a PoolMath SWG log
// entry so the two can be merged into a single step function of SWG rate over time.
export interface LocalSwgEntry {
    ts: string; ppmPerDay: number; hrs: number; pct: number;
    kind?: 'auto' | 'manual'; // applied recommendation vs manual change (default 'auto')
    record?: any;             // the full history record, carried along for display/export
}

export type SwgSource = 'poolmath' | 'local-auto' | 'local-manual';

interface FcEvent { ts: Date; value: number; }
interface SwgEvent { ts: Date; ppmPerDay: number; hrs: number; pct: number; source: SwgSource; record?: any; }

// A PoolMath SWG entry within this long of a local entry is treated as the same
// event, and the local entry wins.
const LOCAL_SWG_MATCH_MS = 60 * 60 * 1000;

// The running-average window is extended back in time, if needed, until it holds
// at least this many FC readings.
const MIN_FC_READINGS_IN_WINDOW = 3;

const SWG_PATTERN = /([\d.]+)\s*ppm\s*FC[\s\S]*?SWG\s*([\d.]+)\s*hrs?\s*@\s*([\d.]+)\s*%/i;

// ---------------------------------------------------------------------------
// Minimal, dependency-free HTML helpers
// ---------------------------------------------------------------------------

// Finds every *top-level* <div ...>...</div> block within `html` whose class
// attribute passes `classTest`. "Top level" means not nested inside another
// matched block -- e.g. two sibling logCard divs are both returned, but a div
// nested inside one of them is not treated as a separate top-level match (it's
// available in that match's `inner` for further, narrower extraction).
function extractDivBlocks(html: string, classTest: (classAttr: string) => boolean):
    { openTag: string; inner: string; start: number; end: number }[] {
    const results: { openTag: string; inner: string; start: number; end: number }[] = [];
    const openTagRe = /<div\b([^>]*)>/gi;
    const tokenRe = /<div\b[^>]*>|<\/div\s*>/gi;
    let m: RegExpExecArray | null;
    while ((m = openTagRe.exec(html))) {
        const attrs = m[1] || '';
        const classMatch = /class\s*=\s*"([^"]*)"/i.exec(attrs) || /class\s*=\s*'([^']*)'/i.exec(attrs);
        const classAttr = classMatch ? classMatch[1] : '';
        if (!classTest(classAttr)) continue;
        const start = m.index;
        const afterOpenTag = openTagRe.lastIndex;
        tokenRe.lastIndex = afterOpenTag;
        let depth = 1;
        let tok: RegExpExecArray | null;
        let closeIdx = -1;
        let closeLen = 0;
        while ((tok = tokenRe.exec(html))) {
            if (tok[0][1] === '/') { // closing tag
                depth--;
                if (depth === 0) { closeIdx = tok.index; closeLen = tok[0].length; break; }
            } else {
                depth++;
            }
        }
        if (closeIdx === -1) { openTagRe.lastIndex = afterOpenTag; continue; } // malformed, skip just this one
        const inner = html.slice(afterOpenTag, closeIdx);
        results.push({ openTag: m[0], inner, start, end: closeIdx + closeLen });
        openTagRe.lastIndex = closeIdx + closeLen; // skip past this whole block
    }
    return results;
}

function decodeEntities(s: string): string {
    return s
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
        .replace(/&bull;/gi, '•');
}

// Rough equivalent of BeautifulSoup's card.get_text(" ", strip=True): strip tags,
// replacing each with a space so adjacent text nodes don't run together, then
// collapse whitespace.
function getText(html: string): string {
    return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Restrict the document to the section belonging to `poolHeading` (an <h1-6>
// whose text matches, case-insensitively), up to the next heading. Falls back
// to the whole document if the heading isn't found or isn't given.
function restrictToHeadingSection(html: string, poolHeading?: string): string {
    if (!poolHeading) return html;
    const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
    let m: RegExpExecArray | null;
    let sectionStart = -1;
    while ((m = headingRe.exec(html))) {
        const text = getText(m[2]);
        if (text.toLowerCase() === poolHeading.toLowerCase()) {
            sectionStart = headingRe.lastIndex;
            break;
        }
    }
    if (sectionStart === -1) {
        logger.warn(`SWG Assist: heading '${poolHeading}' not found on PoolMath page; scanning entire page instead.`);
        return html;
    }
    // Find the next heading after sectionStart to bound the section.
    const nextHeadingRe = /<h[1-6]\b[^>]*>/i;
    const rest = html.slice(sectionStart);
    const next = nextHeadingRe.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
}

function parseTimestamp(dtStr: string): Date | null {
    let s = dtStr.trim();
    // PoolMath emits up to 7 fractional-second digits; JS Date only reliably
    // handles milliseconds (3 digits), so trim any extras.
    s = s.replace(/(\.\d{3})\d+/, '$1');
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
}

function cardTimestamp(cardInner: string): Date | null {
    const m = /<time\b[^>]*\bclass\s*=\s*"[^"]*\btimereal\b[^"]*"[^>]*\bdatetime\s*=\s*"([^"]*)"/i.exec(cardInner)
        || /<time\b[^>]*\bdatetime\s*=\s*"([^"]*)"/i.exec(cardInner);
    return m ? parseTimestamp(m[1]) : null;
}

// A liquid chlorine addition logged in PoolMath: `percent` strength, `ml` volume added.
export interface ChlorineAddition { ts: Date; percent: number; ml: number; }

// Milliliters per unit PoolMath may show an amount in on the share page (the JSON reports a
// normalized mL amount directly).
const ML_PER_UNIT: { [unit: string]: number } = {
    'oz': 29.5735295625, 'fl oz': 29.5735295625, 'gal': 3785.411784, 'qt': 946.352946, 'pt': 473.176473,
    'cup': 236.5882365, 'cups': 236.5882365, 'ml': 1, 'l': 1000,
};
// "70 oz of Liquid Chlorine - 10%" as the share page's addition card reads once its markup is stripped.
const LIQUID_CHLORINE_PATTERN = /([\d.,]+)\s*(fl\s*oz|oz|gal|qt|pt|cups?|ml|l)\b\s*of\s*Liquid\s*Chlorine[^\d]*([\d.]+)\s*%/i;

// ppm of FC a liquid chlorine addition adds to a pool of `gallons` (SwgAssistTests.ts; exported here as before).
export { chlorineAdditionPpm };

interface ParsedCards {
    chlorineAdditions: ChlorineAddition[];
    fcEvents: FcEvent[];
    swgEvents: SwgEvent[];
    cyaEvents: FcEvent[];
    ccEvents: FcEvent[];
    tempEvents: FcEvent[];      // water temperature logged with a test (value is the temperature, in the units it was logged in)
}

// What a read of the share page found: the test readings it lists and the time its oldest entry of any kind goes back to -- everything newer is
// what the page vouches for, so edits and deletions made in PoolMath within that span show up in a calculation. (It is no longer written into the
// history archive: the logging layer's own refresh, PoolMathSync.ts, keeps that exact.)
export interface PageReadings {
    coverageStart?: Date;
    fc: { ts: Date; value: number }[];
    cc: { ts: Date; value: number }[];
    cya: { ts: Date; value: number }[];
    swg: { ts: Date; ppmPerDay: number; hrs: number; pct: number }[];
    chlorine: ChlorineAddition[];
}

function pageReadings(p: ParsedCards): PageReadings {
    const all = [...p.fcEvents, ...p.ccEvents, ...p.cyaEvents, ...p.swgEvents, ...p.chlorineAdditions];
    const coverageStart = all.length ? new Date(Math.min(...all.map(e => e.ts.getTime()))) : undefined;
    return { coverageStart, fc: p.fcEvents, cc: p.ccEvents, cya: p.cyaEvents, swg: p.swgEvents.map(e => ({ ts: e.ts, ppmPerDay: e.ppmPerDay, hrs: e.hrs, pct: e.pct })), chlorine: p.chlorineAdditions };
}

function parseCards(html: string, poolHeading?: string): ParsedCards {
    const section = restrictToHeadingSection(html, poolHeading);
    const cards = extractDivBlocks(section, cls => /\blogCard\b/.test(cls));

    const fcEvents: FcEvent[] = [];
    const swgEvents: SwgEvent[] = [];
    const cyaEvents: FcEvent[] = [];
    const ccEvents: FcEvent[] = [];
    const tempEvents: FcEvent[] = [];
    const chlorineAdditions: ChlorineAddition[] = [];

    for (const card of cards) {
        const ts = cardTimestamp(card.inner);
        if (!ts) continue;

        const text = getText(card.inner);
        const swgMatch = SWG_PATTERN.exec(text);
        if (swgMatch) {
            swgEvents.push({
                ts,
                ppmPerDay: parseFloat(swgMatch[1]),
                hrs: parseFloat(swgMatch[2]),
                pct: parseFloat(swgMatch[3]),
                source: 'poolmath',
            });
            continue;
        }

        const clMatch = LIQUID_CHLORINE_PATTERN.exec(text);
        if (clMatch) {
            const amount = parseFloat(clMatch[1].replace(/,/g, ''));
            const perUnit = ML_PER_UNIT[clMatch[2].toLowerCase().replace(/\s+/g, ' ')];
            const percent = parseFloat(clMatch[3]);
            if (isFinite(amount) && isFinite(percent) && perUnit) chlorineAdditions.push({ ts, percent, ml: amount * perUnit });
            continue;
        }

        const isTestLogCard = /\btestLogCard\b/.test(card.openTag);
        if (!isTestLogCard) continue;

        const chiclets = extractDivBlocks(card.inner, cls => /\bchiclet\b/.test(cls));
        for (const chiclet of chiclets) {
            const divs = extractDivBlocks(chiclet.inner, () => true);
            if (divs.length < 2) continue;
            const valueText = getText(divs[0].inner);
            const labelText = getText(divs[1].inner).toUpperCase();
            const value = parseFloat(valueText);
            if (isNaN(value)) continue;
            if (labelText === 'FC') fcEvents.push({ ts, value });
            else if (labelText === 'CYA') cyaEvents.push({ ts, value });
            else if (labelText === 'CC') ccEvents.push({ ts, value });
            else if (/^(WATER )?TEMP/.test(labelText)) tempEvents.push({ ts, value });
        }
    }

    const sortDedupe = <T extends { ts: Date }>(arr: T[]): T[] => {
        const seen = new Set<string>();
        const out: T[] = [];
        for (const e of arr.sort((a, b) => a.ts.getTime() - b.ts.getTime())) {
            const key = JSON.stringify(e);
            if (!seen.has(key)) { seen.add(key); out.push(e); }
        }
        return out;
    };

    return {
        fcEvents: sortDedupe(fcEvents),
        swgEvents: sortDedupe(swgEvents),
        cyaEvents: sortDedupe(cyaEvents),
        ccEvents: sortDedupe(ccEvents),
        tempEvents: sortDedupe(tempEvents),
        chlorineAdditions: sortDedupe(chlorineAdditions),
    };
}

// The last page parse, kept so re-running the calculation many times over one page (the projection
// accuracy report and what-if sweep do) doesn't re-parse it each time. Matched by the page's content.
let parseCache: { html: string; heading?: string; parsed: ParsedCards } | undefined;
function parseCardsCached(html: string, heading?: string): ParsedCards {
    if (parseCache && parseCache.heading === heading && parseCache.html === html) return parseCache.parsed;
    const parsed = parseCards(html, heading);
    parseCache = { html, heading, parsed };
    return parsed;
}

// The share page lists only recent history, so the reports (projection accuracy and the what-if sweep) can also
// draw on the PoolMath archive -- up to 48 months of FC readings, SWG entries, CYA and liquid chlorine pulled from
// the JSON interface. Where both have an entry within two minutes the page's wins, so an edit isn't listed twice.
// The merge is remembered for the last (page, archive) pair, since the reports re-run the calculation many times.
let mergeCache: { base: ParsedCards; archive: ArchivedHistory; merged: ParsedCards } | undefined;
function parseWithArchive(html: string, heading: string | undefined, archive?: ArchivedHistory): ParsedCards {
    const base = parseCardsCached(html, heading);
    if (!archive) return base;
    if (mergeCache && mergeCache.base === base && mergeCache.archive === archive) return mergeCache.merged;
    const near = (list: { ts: Date }[], t: number) => list.some(e => Math.abs(e.ts.getTime() - t) <= 2 * 60 * 1000);
    const byTime = (a: { ts: Date }, b: { ts: Date }) => a.ts.getTime() - b.ts.getTime();
    const merged: ParsedCards = {
        fcEvents: [...base.fcEvents, ...archive.fc.filter(a => !near(base.fcEvents, a.ts.getTime()))].sort(byTime),
        swgEvents: [...base.swgEvents, ...archive.swg.filter(a => !near(base.swgEvents, a.ts.getTime())).map(a => ({ ts: a.ts, ppmPerDay: a.ppmPerDay, hrs: a.hrs, pct: a.pct, source: 'poolmath' as SwgSource }))].sort(byTime),
        cyaEvents: [...base.cyaEvents, ...archive.cya.filter(a => !near(base.cyaEvents, a.ts.getTime()))].sort(byTime),
        ccEvents: base.ccEvents,
        tempEvents: [...base.tempEvents, ...(archive.temp || []).filter(a => !near(base.tempEvents, a.ts.getTime()))].sort(byTime),
        chlorineAdditions: [...base.chlorineAdditions, ...archive.chlorine.filter(a => !near(base.chlorineAdditions, a.ts.getTime()))].sort(byTime),
    };
    mergeCache = { base, archive, merged };
    return merged;
}

// Combines PoolMath SWG entries with locally logged applied recommendations. Local
// entries always count; a PoolMath entry is dropped only if a local entry lies
// within LOCAL_SWG_MATCH_MS of it (i.e. they describe the same change).
function mergeSwgEvents(poolMath: SwgEvent[], local: LocalSwgEntry[]): { events: SwgEvent[]; replaced: number; localUsed: number } {
    const localEvents: SwgEvent[] = [];
    for (const l of local) {
        const ts = new Date(l.ts);
        if (isNaN(ts.getTime()) || !isFinite(l.ppmPerDay) || !isFinite(l.hrs) || !isFinite(l.pct)) continue;
        localEvents.push({ ts, ppmPerDay: l.ppmPerDay, hrs: l.hrs, pct: l.pct, source: l.kind === 'manual' ? 'local-manual' : 'local-auto', record: l.record });
    }
    const kept = poolMath.filter(p => !localEvents.some(l => Math.abs(l.ts.getTime() - p.ts.getTime()) <= LOCAL_SWG_MATCH_MS));
    const events = [...kept, ...localEvents].sort((a, b) => a.ts.getTime() - b.ts.getTime());
    return { events, replaced: poolMath.length - kept.length, localUsed: localEvents.length };
}

function swgRateAt(swgEvents: SwgEvent[], t: Date): number {
    let rate = 0;
    for (const e of swgEvents) {
        if (e.ts.getTime() <= t.getTime()) rate = e.ppmPerDay;
        else break;
    }
    return rate;
}

// Integral of the SWG step-function rate over [t1, t2], in ppm.
function generatedBetween(swgEvents: SwgEvent[], t1: Date, t2: Date): number {
    if (swgEvents.length === 0) return 0;
    const points = Array.from(new Set(
        [t1.getTime(), ...swgEvents.filter(e => e.ts.getTime() > t1.getTime() && e.ts.getTime() < t2.getTime()).map(e => e.ts.getTime()), t2.getTime()]
    )).sort((a, b) => a - b);
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
        const a = new Date(points[i]);
        const b = points[i + 1];
        const rate = swgRateAt(swgEvents, a);
        const days = (b - points[i]) / 86400000;
        total += rate * days;
    }
    return total;
}

// The SWG event in effect at time t (same "most recent at-or-before" rule as
// swgRateAt, but returning the event itself rather than just its rate).
function swgEventAt(swgEvents: SwgEvent[], t: Date): SwgEvent | undefined {
    let event: SwgEvent | undefined;
    for (const e of swgEvents) {
        if (e.ts.getTime() <= t.getTime()) event = e;
        else break;
    }
    return event;
}

// Like generatedBetween(), but for the partial/in-progress period since the last FC
// reading rather than a complete historical interval: credits each SWG rate change
// only for the actual run-window hours (via dailyWindowOverlapHours) it was in
// effect during, instead of attributing the whole elapsed span to whatever rate is
// currently active. Without this, several manual % changes since the last FC
// reading would have the latest one silently backdated over the entire elapsed
// time.
function swgGeneratedSinceLastReading(swgEvents: SwgEvent[], t1: Date, t2: Date, swgStart: TimeOfDay, tz: string): number {
    if (swgEvents.length === 0 || t2.getTime() <= t1.getTime()) return 0;
    const points = Array.from(new Set(
        [t1.getTime(), ...swgEvents.filter(e => e.ts.getTime() > t1.getTime() && e.ts.getTime() < t2.getTime()).map(e => e.ts.getTime()), t2.getTime()]
    )).sort((a, b) => a - b);
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
        const segStart = new Date(points[i]);
        const segEnd = new Date(points[i + 1]);
        const event = swgEventAt(swgEvents, segStart);
        if (!event || event.hrs <= 0) continue;
        const ratePerHour = event.ppmPerDay / event.hrs;
        const hours = dailyWindowOverlapHours(segStart, segEnd, swgStart, event.hrs, tz);
        total += ratePerHour * hours;
    }
    return total;
}

// ---------------------------------------------------------------------------
// Time-of-day / timezone helpers (dependency-free; see module comment above)
// ---------------------------------------------------------------------------

interface TimeOfDay { hour: number; minute: number; second: number; }

// Building an Intl.DateTimeFormat is slow (a fraction of a millisecond, more on a Raspberry Pi), and one calculation used to build several hundred
// of them in the helpers below (the deadline bisection alone calls runWindowHoursBetween 60 times, three formatters each); Tune runs thousands of
// calculations. A formatter gives the same parts whichever call it serves, so one of each kind is kept per time zone and reused: a handful of
// small objects in all (five kinds times the time zones used, normally one), never growing with the calculations. Tests switch the cache off to
// check that the results are the same either way.
const DTF_OPTIONS: { [kind: string]: Intl.DateTimeFormatOptions } = {
    hm: { hourCycle: 'h23', hour: 'numeric', minute: 'numeric' } as any,                                                              // localMinutesOfDay
    full: { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' },   // tzOffsetMinutes
    ymdhm: { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' },                    // formatLocalDateTime
    ymd: { year: 'numeric', month: '2-digit', day: '2-digit' },                                                                       // localYmd
    hms: { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' },                                                 // localMinuteOfDay
};
const dtfCache = new Map<string, Intl.DateTimeFormat>();
let dtfCacheEnabled = true;
function dateTimeFormat(kind: string, timeZone: string): Intl.DateTimeFormat {
    if (!dtfCacheEnabled) return new Intl.DateTimeFormat('en-US', Object.assign({ timeZone }, DTF_OPTIONS[kind]));
    const key = `${kind}|${timeZone}`;
    let f = dtfCache.get(key);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', Object.assign({ timeZone }, DTF_OPTIONS[kind]));   // an unknown time zone throws here, as before, and is not kept
        dtfCache.set(key, f);
    }
    return f;
}
function setDateTimeFormatCache(on: boolean) { dtfCacheEnabled = on; dtfCache.clear(); }

// Drops what the calculations keep between calls: the last page parse, the last page + archive merge (both hold the whole history) and the date
// formatters. Called when a Tune ends, so nothing it built stays in memory afterwards; the next calculation builds again what it needs. The
// results do not change.
export function releaseCalculationCaches() {
    parseCache = undefined;
    mergeCache = undefined;
    dtfCache.clear();
}

function parseTimeOfDay(s: string): TimeOfDay {
    const trimmed = s.trim().toUpperCase().replace(/\s+/g, '');
    let m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed); // 07:00 / 19:00 / 07:00:00 (24h)
    if (m && !/[AP]M/.test(trimmed)) {
        return { hour: parseInt(m[1], 10), minute: parseInt(m[2], 10), second: m[3] ? parseInt(m[3], 10) : 0 };
    }
    m = /^(\d{1,2}):(\d{2})(AM|PM)$/.exec(trimmed); // 7:00AM
    if (m) return { hour: to24Hour(parseInt(m[1], 10), m[3]), minute: parseInt(m[2], 10), second: 0 };
    m = /^(\d{1,2})(AM|PM)$/.exec(trimmed); // 7AM
    if (m) return { hour: to24Hour(parseInt(m[1], 10), m[2]), minute: 0, second: 0 };
    throw new Error(`Could not parse time of day: '${s}' (try '07:00' or '7am')`);
}

function to24Hour(h: number, meridian: string): number {
    if (meridian === 'AM') return h === 12 ? 0 : h;
    return h === 12 ? 12 : h + 12;
}

// Hours from `start` to `stop`, treating stop <= start as running past midnight
// into the next day (e.g. start 10pm, stop 6am -> 8.0 hours).
// Minutes after local midnight (in `timeZone`) at `instant`.
function localMinutesOfDay(instant: Date, timeZone: string): number {
    const dtf = dateTimeFormat('hm', timeZone);
    const parts: any = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    return (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10);
}

// The first instant by which the SWG will have been on for `onHours` hours after `from`, counting only the run window (the off hours in between add nothing).
// A run period is one run window, so N periods are N x the window length. Found by bisection: the hours between two instants only grow with the later one.
function deadlineAfterRunHours(from: Date, onHours: number, start: TimeOfDay, stop: TimeOfDay, timeZone: string): Date {
    const a = start.hour * 60 + start.minute + start.second / 60, b = stop.hour * 60 + stop.minute + stop.second / 60;
    const lenHours = (b > a ? b - a : b + 1440 - a) / 60;
    if (!(lenHours > 0) || !(onHours > 0)) return new Date(from.getTime() + Math.max(0, onHours) * 3600000);
    let lo = 0, hi = (onHours / lenHours + 2) * 1440;     // minutes: always enough, since every day holds one window
    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        if (runWindowHoursBetween(from, new Date(from.getTime() + mid * 60000), start, stop, timeZone) >= onHours - 1e-6) hi = mid; else lo = mid;
    }
    return new Date(from.getTime() + Math.ceil(hi - 1e-4) * 60000);   // to the whole minute, so a deadline at the end of a window reads 17:06, not 17:05:59
}

// The next time the SWG's run window opens, strictly after `instant`. Worked out on the clock of `timeZone`, so on a day the clocks change it is still the time the
// window opens by the clock, not that many minutes later.
function nextRunStartAfter(instant: Date, start: TimeOfDay, timeZone: string): Date {
    const today = localYmd(instant, timeZone);
    const first = zonedTimeToUtc(today.year, today.month, today.day, start, timeZone);
    if (first.getTime() > instant.getTime()) return first;
    const next = addDays(today, 1);
    return zonedTimeToUtc(next.year, next.month, next.day, start, timeZone);
}
export function nextWindowStartAfter(instant: Date, startTime: string, timeZone: string): Date {
    return nextRunStartAfter(instant, parseTimeOfDay(startTime), timeZone);
}

const TROUGH_MAX_ADD_PPM = 1;   // never aim more than this above the target to protect the overnight low

// How many hours of the SWG's daily run window fall between two instants. Every whole 24 hours holds one full run; the rest of the period holds only the part of
// the run that lies inside it, so a half-day target period can hold the whole run, part of it, or none of it. The span is measured on the wall clock of `timeZone`
// (a day the clocks change is 23 or 25 hours long, and still holds the run once, where it falls on the clock).
function runWindowHoursBetween(from: Date, to: Date, start: TimeOfDay, stop: TimeOfDay, timeZone: string): number {
    const a = start.hour * 60 + start.minute + start.second / 60;
    const b = stop.hour * 60 + stop.minute + stop.second / 60;
    const len = b > a ? b - a : b + 1440 - a;     // a window may run past midnight
    const totalMin = Math.max(0, ((to.getTime() + tzOffsetMinutes(to, timeZone) * 60000) - (from.getTime() + tzOffsetMinutes(from, timeZone) * 60000)) / 60000);
    const full = Math.floor(totalMin / 1440), rem = totalMin - full * 1440;
    const s = localMinutesOfDay(from, timeZone), e = s + rem;
    const overlap = (w0: number, w1: number) => Math.max(0, Math.min(e, w1) - Math.max(s, w0));
    // the window as it falls the day before, the same day and the next day, so one that crosses midnight is counted on both sides of it
    const mins = full * len + overlap(a - 1440, a - 1440 + len) + overlap(a, a + len) + overlap(a + 1440, a + 1440 + len);
    return mins / 60;
}

function durationHours(start: TimeOfDay, stop: TimeOfDay): number {
    const startSecs = start.hour * 3600 + start.minute * 60 + start.second;
    const stopSecs = stop.hour * 3600 + stop.minute * 60 + stop.second;
    let deltaSecs = stopSecs - startSecs;
    if (deltaSecs <= 0) deltaSecs += 24 * 3600;
    return deltaSecs / 3600;
}

// Offset (minutes) such that: utcMillis = wallClockAsUTCMillis - offset*60000
function tzOffsetMinutes(instant: Date, timeZone: string): number {
    const dtf = dateTimeFormat('full', timeZone);
    const parts: any = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return (asUtc - instant.getTime()) / 60000;
}

// Constructs the UTC Date corresponding to a wall-clock date/time in `timeZone`.
function zonedTimeToUtc(year: number, month: number, day: number, t: TimeOfDay, timeZone: string): Date {
    const wallAsUtc = Date.UTC(year, month - 1, day, t.hour, t.minute, t.second);
    let guess = new Date(wallAsUtc);
    for (let i = 0; i < 2; i++) {
        const offsetMin = tzOffsetMinutes(guess, timeZone);
        guess = new Date(wallAsUtc - offsetMin * 60000);
    }
    return guess;
}

// The next time (at least `minMs` from now) a periodic check should fire when checks are
// pinned to the clock: every `hours` hours counting from `startTime` (wall-clock, in
// `timeZone`), restarting at `startTime` each day -- e.g. start 06:00 every 12h = 06:00 and
// 18:00; start 06:00 every 5h = 06:00, 11:00, 16:00, 21:00, then 06:00 again. Only meaningful
// for intervals under 24h (a longer interval can't be pinned to a time of day this way).
export function nextScheduledCheck(now: Date, startTime: string, hours: number, timeZone: string, minMs: number): Date {
    const t = parseTimeOfDay(startTime);
    const intervalMs = hours * 3600000;
    const earliest = now.getTime() + minMs;
    const today = localYmd(now, timeZone);
    const anchorOn = (ymd: { year: number; month: number; day: number }) => zonedTimeToUtc(ymd.year, ymd.month, ymd.day, t, timeZone).getTime();
    for (let d = -1; d <= 1; d++) {
        const day = addDays(today, d);
        const anchor = anchorOn(day);
        const nextAnchor = anchorOn(addDays(day, 1));
        // `k * hours < 24`: a day holds the checks of its 24 nominal hours, so the day the clocks go back (25 hours) does not get an extra one an hour before the next anchor
        for (let k = 0; k * hours < 24 && anchor + k * intervalMs < nextAnchor; k++) {
            const at = anchor + k * intervalMs;
            if (at >= earliest) return new Date(at);
            // A check time that falls inside the floor (a restart or a settings save a minute before it) runs at the floor: skipping it would leave a whole interval
            // (12 hours) without a check. A check time already past (the check that has just run re-arms right after its own time) is not made up here.
            if (at >= now.getTime()) return new Date(earliest);
        }
    }
    return new Date(earliest + intervalMs);
}

// The latest known check time in ms: the saved last check and the last attempt in this process (0 or undefined when there has been none), ignoring whichever is
// missing. (A plain Math.max over them returns NaN when one is missing, which hid every missed check on start.)
export function latestCheckMs(lastCheckedAt: string | number | undefined, attemptAtMs: number | undefined): number | undefined {
    const a = typeof lastCheckedAt === 'number' ? lastCheckedAt : (lastCheckedAt ? new Date(lastCheckedAt).getTime() : NaN);
    const b = typeof attemptAtMs === 'number' && attemptAtMs > 0 ? attemptAtMs : NaN;
    const known = [a, b].filter(x => !isNaN(x));
    return known.length ? Math.max(...known) : undefined;
}

// Whether a scheduled check time passed while no check ran (njsPC was not running over it): the latest check time at or before `now` is later than the last
// check (a minute of slack, since a check records its time as it runs) and nothing newer is known. A check that has never run is not "missed" (a fresh setup
// starts at the next check time). Used at start to make up one check shortly after, not to catch up several.
export function missedScheduledCheck(now: Date, lastCheckedAt: string | number | undefined, startTime: string, hours: number, timeZone: string): boolean {
    const last = typeof lastCheckedAt === 'number' ? lastCheckedAt : (lastCheckedAt ? new Date(lastCheckedAt).getTime() : NaN);
    if (isNaN(last)) return false;
    const t = parseTimeOfDay(startTime);
    const intervalMs = hours * 3600000;
    const today = localYmd(now, timeZone);
    let prev = -Infinity;
    for (let d = -1; d <= 1; d++) {
        const day = addDays(today, d);
        const anchor = zonedTimeToUtc(day.year, day.month, day.day, t, timeZone).getTime();
        const nextAnchor = zonedTimeToUtc(addDays(day, 1).year, addDays(day, 1).month, addDays(day, 1).day, t, timeZone).getTime();
        for (let k = 0; k * hours < 24 && anchor + k * intervalMs < nextAnchor; k++) {
            const at = anchor + k * intervalMs;
            if (at <= now.getTime() && at > prev) prev = at;
        }
    }
    return prev > -Infinity && last < prev - 60000;
}

// 'YYYY-MM-DD HH:mm' wall-clock time of `instant` in `timeZone`.
export function formatLocalDateTime(instant: Date, timeZone: string): string {
    const dtf = dateTimeFormat('ymdhm', timeZone);
    const parts: any = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function localYmd(instant: Date, timeZone: string): { year: number; month: number; day: number } {
    const dtf = dateTimeFormat('ymd', timeZone);
    const parts: any = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    return { year: +parts.year, month: +parts.month, day: +parts.day };
}

function addDays(ymd: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
    const d = new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day));
    d.setUTCDate(d.getUTCDate() + days);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// Total hours that a daily-repeating run window [startTime, startTime+durationHours),
// defined in the local time zone `tz`, overlaps the interval [t1, t2].
function dailyWindowOverlapHours(t1: Date, t2: Date, startTime: TimeOfDay, duration: number, tz: string): number {
    if (t2.getTime() <= t1.getTime() || duration <= 0) return 0;
    let total = 0;
    let day = addDays(localYmd(t1, tz), -1);
    const lastDay = addDays(localYmd(t2, tz), 1);
    // Bound the loop defensively -- this should never run more than a few dozen
    // iterations for realistic inputs, but a malformed config should not hang.
    for (let i = 0; i < 400; i++) {
        const windowStart = zonedTimeToUtc(day.year, day.month, day.day, startTime, tz);
        const windowEnd = new Date(windowStart.getTime() + duration * 3600000);
        const overlapStart = new Date(Math.max(windowStart.getTime(), t1.getTime()));
        const overlapEnd = new Date(Math.min(windowEnd.getTime(), t2.getTime()));
        if (overlapEnd.getTime() > overlapStart.getTime()) total += (overlapEnd.getTime() - overlapStart.getTime()) / 3600000;
        if (day.year === lastDay.year && day.month === lastDay.month && day.day === lastDay.day) break;
        day = addDays(day, 1);
    }
    return total;
}

// ---------------------------------------------------------------------------
// PoolMath fetch
// ---------------------------------------------------------------------------

// PoolMath rate limits the share endpoint (about one request a minute): the background history sync (PoolMathSync.ts) leaves a gap after any request
// made here, and this records its own (noteShareRequest, kept with the archive reader in PoolMathArchive.ts).

// The PoolMath page the last calculation read, kept so the projection points (AutoSwgProjection.ts) can be worked out from it without another request.
let lastPage: { html: string; at: number } | undefined;
export function cachedPageHtml(maxAgeMs: number): string | undefined {
    return lastPage && Date.now() - lastPage.at <= maxAgeMs ? lastPage.html : undefined;
}

function fetchHtml(shareCodeOrUrl: string): Promise<string> {
    noteShareRequest();
    const url = shareCodeOrUrl.startsWith('http') ? shareCodeOrUrl : `https://api.poolmathapp.com/share/${shareCodeOrUrl}`;
    const options = { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (nodejs-poolController SWG Assist)' } };
    return new Promise<string>((resolve, reject) => {
        try {
            const req = https.request(url, options, res => {
                if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    fetchHtml(res.headers.location).then(resolve, reject);
                    return;
                }
                if (res.statusCode && res.statusCode >= 400) {
                    reject(new Error(`PoolMath returned HTTP ${res.statusCode} for ${url}`));
                    res.resume();
                    return;
                }
                let data = '';
                res.on('data', d => { data += d; });
                res.on('end', () => resolve(data));
            });
            req.on('error', err => reject(err));
            req.end();
        } catch (err) { reject(err); }
    });
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

// The chlorinator's pool setpoint only accepts whole-number percentages. Round
// up only when the fractional part is genuinely more than half (e.g. 19.7 ->
// 20), and round down otherwise (e.g. 19.3 -> 19, and a tie at exactly .5
// rounds down too) -- this avoids always ceiling small fractional overshoots
// up a full point while still preferring to slightly over- rather than
// under-shoot when the fraction is meaningfully large.
function roundDutyCyclePct(pct: number): number {
    const floor = Math.floor(pct);
    return (pct - floor) > 0.5 ? floor + 1 : floor;
}

// Share (0..1) of a day's chlorine loss that falls in daylight under the parabolic model:
// loss rate follows a parabola over the 24h day, peaking at solar noon and falling to zero
// at midnight, so with a day of `dayHours` (half-length h) the daylight area is
// 2h - h^3/216 out of a 24h total of 16. ~0.56 for a 9.5h winter day, ~0.67 for 11.6h,
// ~0.78 for a 14h summer day.
// How much of a day's chlorine consumption falls in daylight, from how much less is used at night: with the night rate at `ratio` times the day rate, the day's
// share is dayHours / (dayHours + ratio x nightHours). 0.5 is the usual figure for a well-kept pool (sunlight does most of the work); a pool's own history can
// suggest another (Tune scores the alternatives).
export const NIGHT_BURN_RATIO_DEFAULT = 0.5;
export function ratioDaytimeShare(dayHours: number, ratio: number): number { return dayHours / (dayHours + ratio * (24 - dayHours)); }

export function parabolicDaytimeShare(dayHours: number): number {
    const h = Math.max(0, Math.min(12, dayHours / 2));
    return (2 * h - (h * h * h) / 216) / 16;
}

// Local wall-clock minutes since midnight (0..1440) of `instant` in `timeZone`.
function localMinuteOfDay(instant: Date, timeZone: string): number {
    const dtf = dateTimeFormat('hms', timeZone);
    const parts: any = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    return (+parts.hour) * 60 + (+parts.minute) + (+parts.second) / 60;
}

// How many "days" of consumption the span [from, to] represents. Every whole 24h block
// counts as exactly 1 (whatever time of day it starts); only the leftover partial block is
// weighted -- daylight minutes carry `share` of a day's loss spread evenly over the day
// length, night minutes the rest spread over the night. Today's sunrise/sunset are used for
// every day, a few minutes' drift either way across a window.
export function consumptionDayEquivalents(from: Date, to: Date, timeZone: string, daylight: { sunriseMin: number; sunsetMin: number; share: number }): number {
    const spanMin = (to.getTime() - from.getTime()) / 60000;
    if (spanMin <= 0) return 0;
    const whole = Math.floor(spanMin / 1440);
    const leftover = spanMin - whole * 1440;
    if (leftover <= 0) return whole;
    const dayLen = daylight.sunsetMin - daylight.sunriseMin;
    const s = localMinuteOfDay(new Date(from.getTime() + whole * 86400000), timeZone);
    let dayMin = 0;
    for (const k of [0, 1]) {
        const lo = daylight.sunriseMin + 1440 * k, hi = daylight.sunsetMin + 1440 * k;
        dayMin += Math.max(0, Math.min(s + leftover, hi) - Math.max(s, lo));
    }
    const nightMin = leftover - dayMin;
    return whole + dayMin * (daylight.share / dayLen) + nightMin * ((1 - daylight.share) / (1440 - dayLen));
}

// ppm/day the SWG can add at 100% duty cycle over a `swgHours`-long daily run
// window. swgLbsPerDay is the manufacturer's rated output over a full 24h day, so
// only swgHours/24 of it is achievable within the window.
function ppmPerDayAtFullDuty(gallons: number, swgLbsPerDay: number, swgHours: number): number {
    const ratedPpmPer24h = (swgLbsPerDay * 1_000_000) / (gallons * 8.34);
    return ratedPpmPer24h * (swgHours / 24);
}

// SWG capacity for a configured run window, e.g. to convert a logged SWG % into a
// PoolMath-style "X ppm FC per day" figure. Throws if a time can't be parsed.
export function computeSwgCapacity(p: { gallons: number; swgLbsPerDay: number; swgStartTime: string; swgStopTime: string }): { ppmPerDayAtFull: number; hours: number } {
    const hours = durationHours(parseTimeOfDay(p.swgStartTime), parseTimeOfDay(p.swgStopTime));
    return { ppmPerDayAtFull: ppmPerDayAtFullDuty(p.gallons, p.swgLbsPerDay, hours), hours };
}

// Which numbers drove a live check with an active model chosen (SwgAssistEstimator.ts): the model (absent: the built-in calculation, after every model
// in line was skipped), its numbers, why the ones before it were not used, and the built-in numbers beside them.
export interface AutoSwgControl {
    model?: string; basis?: string; version?: number; run?: string;
    skipped?: { model: string; reason: string }[];
    fcNow: number; burnPerDay: number; maintenancePct: number;
    builtIn: { fcNow: number; burnPerDay: number; maintenancePct: number };
    // FC model contract 1.4: the model's generation and trust, when it gave them; logged with the check, not used by it
    generation?: EstimateGeneration; trust?: EstimateTrust;
}

type SaltDropInput = { fromPpm: number; toPpm: number; pct: number; fromAt: string; toAt: string; addedPpm?: number };
// How a fall in the chlorinator's salt reading is described. fromAt is the end of the 24-hour block whose median is the earlier level. With salt logged
// as added since then, the reading is compared with what it should read (the earlier level plus the addition), not with the earlier level alone: "fell
// from about 3300 to 3300 ppm (11%)" read as nonsense when the 11% was the shortfall against the 3699 expected after a 399 ppm addition.
export function saltDropText(sd: SaltDropInput, timezone: string): string {
    const from = formatLocalDateTime(new Date(sd.fromAt), timezone), to = formatLocalDateTime(new Date(sd.toAt), timezone);
    if (sd.addedPpm) return `The chlorinator's salt reading is about ${Math.round(sd.toPpm)} ppm at ${to}. It read about ${Math.round(sd.fromPpm)} ppm up to ${from}, and with the salt you logged adding since (about ${Math.round(sd.addedPpm)} ppm) it should read about ${Math.round(sd.fromPpm + sd.addedPpm)} ppm, so it is ${(sd.pct * 100).toFixed(0)}% lower than expected`;
    return `The chlorinator's salt reading fell from about ${Math.round(sd.fromPpm)} to ${Math.round(sd.toPpm)} ppm (${(sd.pct * 100).toFixed(0)}%) between ${from} and ${to}`;
}
// The salt drop the storm response may act on, for a last FC reading at lastFcMs: stormSaltDrop when the caller found one for that reading (or a later one),
// otherwise saltDrop when its earlier level (the middle of its 24-hour block) is at or after the reading. See AutoSwgSaltHistory.recentDrop's sinceMs.
export function stormSaltDropFor(p: { saltDrop?: SaltDropInput; stormSaltDrop?: SaltDropInput; stormSaltSince?: string }, lastFcMs: number): SaltDropInput | undefined {
    const after = (sd: SaltDropInput | undefined) => sd && new Date(sd.fromAt).getTime() - 43200000 >= lastFcMs ? sd : undefined;
    if ('stormSaltDrop' in p) {
        const since = p.stormSaltSince ? new Date(p.stormSaltSince).getTime() : NaN;
        return !isNaN(since) && since >= lastFcMs ? p.stormSaltDrop : after(p.stormSaltDrop);
    }
    return after(p.saltDrop);
}

// The calculation in three steps (restructure plan, stage 1): cleanTests reads the tests and the SWG record and cleans the tests (SwgAssistTests.ts);
// belief works out where FC is now and the burn (the built-in projection with today's hedges, or the active model's numbers); decision works out the %
// from them (the storm and outage response, range control or the target, Away, the floors). The result is exactly what the single function gave.
export async function computeRecommendation(params: AutoSwgParams, html?: string, localSwgEntries: LocalSwgEntry[] = [], onPageParsed?: (page: PageReadings) => void, archive?: ArchivedHistory): Promise<AutoSwgResult> {
    const tests = await cleanTests(params, html, localSwgEntries, onPageParsed, archive);
    const b = await belief(tests);
    return decision(tests, b);
}

// The settings as they apply to belief: 'hedges' (today's projection) is the only mode this build has; 'uncertainty' falls back to it for every check.
export type AutoSwgBeliefMode = 'hedges' | 'uncertainty';
export interface AutoSwgBeliefRecord { fcNow: number; sigma?: number; source: 'hedges'; requested?: AutoSwgBeliefMode; fallback?: string; }
export interface AutoSwgGenerationRecord { ppmPerHourAtFull: number; factor: number; source: 'setting'; }
// The output factor in force: the setting when it is a number within OUTPUT_FACTOR_LIMITS, else 1 (the rated output).
export const OUTPUT_FACTOR_LIMITS = { min: 0.5, max: 1.1 };
export function outputFactorOf(setting: number | undefined): number {
    return typeof setting === 'number' && isFinite(setting) && setting >= OUTPUT_FACTOR_LIMITS.min && setting <= OUTPUT_FACTOR_LIMITS.max ? setting : 1;
}

// The cleaned test set as known at params.asOf (the plugin host's shared.cleanTests): the same cleaning the calculation uses, nothing worked out past it.
export async function cleanTestSetAsOf(params: AutoSwgParams, html?: string, localSwgEntries: LocalSwgEntry[] = [], archive?: ArchivedHistory): Promise<CleanTest[]> {
    const t = await cleanTests(params, html, localSwgEntries, undefined, archive);
    return cleanTestSet(t.fcEvents, t.cyaEvents, t.intervals, t.addedBetween);
}

type SwgTestSet = Awaited<ReturnType<typeof cleanTests>>;
type SwgBelief = Awaited<ReturnType<typeof belief>>;

// Step 1: the tests, the SWG record and the generation primitives, with the tests cleaned (as known by asOf, liquid chlorine credited, anomalies flagged).
async function cleanTests(params: AutoSwgParams, html: string | undefined, localSwgEntries: LocalSwgEntry[], onPageParsed: ((page: PageReadings) => void) | undefined, archive: ArchivedHistory | undefined) {
    const rationale: string[] = [];
    const swgStart = parseTimeOfDay(params.swgStartTime);
    const swgStop = parseTimeOfDay(params.swgStopTime);
    const swgHours = durationHours(swgStart, swgStop);

    const pageHtml = html || await fetchHtml(params.shareCode);
    if (!html) lastPage = { html: pageHtml, at: Date.now() };
    const parsedCards = parseWithArchive(pageHtml, params.poolName, archive);
    // With `asOf`, only what had been logged by then counts.
    const asOfMs = params.asOf ? params.asOf.getTime() : undefined;
    const upTo = <T extends { ts: Date }>(list: T[]): T[] => knownBy(list, asOfMs);
    let dataMs = asOfMs;
    if (params.dataAsOf) dataMs = typeof asOfMs === 'undefined' ? params.dataAsOf.getTime() : Math.min(asOfMs, params.dataAsOf.getTime());
    const upToData = <T extends { ts: Date }>(list: T[]): T[] => knownBy(list, dataMs);
    const fcEvents = upToData(parsedCards.fcEvents);
    const poolMathSwgEvents = upTo(parsedCards.swgEvents);
    const cyaEvents = upToData(parsedCards.cyaEvents);
    const tempEvents = upToData(parsedCards.tempEvents);
    if (typeof asOfMs !== 'undefined') localSwgEntries = localSwgEntries.filter(e => new Date(e.ts).getTime() <= asOfMs);
    if (onPageParsed) {
        try { onPageParsed(pageReadings(parsedCards)); }
        catch (err) { logger.warn(`SWG Assist: could not refresh the PoolMath history archive from the page: ${err.message}`); }
    }

    if (fcEvents.length === 0) throw new Error('No FC test readings found on the PoolMath page. The page markup may have changed, or the share code/pool name may be wrong.');
    const swgMerge = mergeSwgEvents(poolMathSwgEvents, localSwgEntries);
    const swgEvents = swgMerge.events;
    if (swgEvents.length === 0) throw new Error('No SWG log entries found on the PoolMath page or in the local SWG % change log. The page markup may have changed, or the share code/pool name may be wrong.');

    // Does the SWG rating njsPC converts a % with (swgLbsPerDay) agree with the one PoolMath credited its
    // recent SWG entries with? PoolMath credits an entry with % x rated lbs/day x hours/24 (as ppm for the
    // pool), so each recent entry implies a rating; if they agree with each other and not with the setting,
    // the setting is probably stale (a swapped cell, say) and every recommended % is off by about that much.
    // Entries whose credit is tiny are skipped (PoolMath rounds it to 0.1 ppm).
    let ratingNote: string | undefined;
    if (params.swgLbsPerDay > 0 && params.gallons > 0) {
        const perLb = 1_000_000 / (params.gallons * 8.34);
        const implied = poolMathSwgEvents.filter(e => e.pct > 0 && e.hrs > 0 && e.ppmPerDay >= 1.0)
            .slice(-6).map(e => e.ppmPerDay / (e.pct / 100) / (e.hrs / 24) / perLb);
        if (implied.length >= 3) {
            const sorted = implied.slice().sort((a, b) => a - b);
            const mid = Math.floor(sorted.length / 2);
            const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
            const agreeing = implied.filter(v => Math.abs(v / median - 1) <= SWG_RATING_TOLERANCE).length;
            const diff = params.swgLbsPerDay / median - 1;
            if (agreeing >= 3 && agreeing * 2 > implied.length && Math.abs(diff) > SWG_RATING_TOLERANCE) {
                ratingNote = `PoolMath's recent SWG entries imply a rated output of about ${median.toFixed(2)} lbs/day, but the SWG Rating here is ${params.swgLbsPerDay} lbs/day (${diff > 0 ? '+' : ''}${(diff * 100).toFixed(0)}%). `
                    + `njsPC turns a % into ppm using its own rating, so the recommended % will tend to be ${diff > 0 ? 'too low' : 'too high'}. If you changed the cell, update the SWG Rating here (and the rating in PoolMath).`;
                rationale.push(`WARNING: ${ratingNote}`);
            }
        }
    }

    // Daylight weighting for the partial days between FC readings (see
    // consumptionDayEquivalents); undefined when sunrise/sunset aren't known, in which case
    // time is counted by the clock.
    let daylight: { sunriseMin: number; sunsetMin: number; share: number; dayHours: number; auto: boolean; ratio: number } | undefined;
    if (params.sunriseTime && params.sunsetTime) {
        try {
            const sr = parseTimeOfDay(params.sunriseTime), ss = parseTimeOfDay(params.sunsetTime);
            const sunriseMin = sr.hour * 60 + sr.minute, sunsetMin = ss.hour * 60 + ss.minute;
            const dayMin = sunsetMin - sunriseMin;
            if (dayMin > 0 && dayMin < 1440) {
                const auto = !(params.daytimeSharePct > 0);
                const ratio = typeof params.nightBurnRatio === 'number' && params.nightBurnRatio > 0 ? params.nightBurnRatio : NIGHT_BURN_RATIO_DEFAULT;
                const share = auto ? ratioDaytimeShare(dayMin / 60, ratio) : Math.min(0.99, params.daytimeSharePct / 100);
                daylight = { sunriseMin, sunsetMin, share, dayHours: dayMin / 60, auto, ratio };
            }
        }
        catch (err) { logger.warn(`SWG Assist: ignoring unusable sunrise/sunset (${err.message}); counting time by the clock.`); }
    }
    const dayEquivalents = (a: Date, b: Date): number => daylight ? consumptionDayEquivalents(a, b, params.timezone, daylight) : (b.getTime() - a.getTime()) / 86400000;
    // The clock time at which `days` days of consumption (day equivalents, so the night counts for less) will have passed after `from`: whole 24 hour blocks
    // count as one day each, and the rest is found within the next block. Without daylight times it is plain clock days.
    const dateAfterDayEquivalents = (from: Date, days: number): Date => {
        if (!daylight) return new Date(from.getTime() + days * 86400000);
        const whole = Math.floor(days), frac = days - whole;
        const start = new Date(from.getTime() + whole * 86400000);
        if (frac <= 1e-9) return start;
        let lo = 0, hi = 86400000;
        for (let i = 0; i < 40; i++) {
            const mid = (lo + hi) / 2;
            if (dayEquivalents(start, new Date(start.getTime() + mid)) < frac) lo = mid; else hi = mid;
        }
        return new Date(start.getTime() + hi);
    };

    // Liquid chlorine added between two points counts as FC the SWG didn't make.
    const additions = upTo(parsedCards.chlorineAdditions);
    const creditAdditions = creditsChlorine(params.creditChlorineAdditions, params.gallons, additions);
    const addedBetween = (a: Date, b: Date): number => chlorineCreditBetween(additions, params.gallons, creditAdditions, a, b);

    // Super chlorinate: the cell at 100% for the run's powered hours, while the % setting (and so the SWG entries) stays as it was. Each run is credited as
    // FC added, like liquid chlorine: what the cell made at 100% in the run, less what the SWG entries already credit for the span. The subtraction takes out
    // whatever the step function holds there (the normal %, an apply during the run, PoolMath's 100% entry for the run), so the credit is the same whichever
    // of them PoolMath or the local log has. The burn intervals spread the normal % evenly over the day (generatedBetween), while the cell really makes it in
    // the run window; the normal % would have made its window hours' worth in the span, not an even share, so that difference is taken out as well (normalEvents:
    // the SWG entries without PoolMath's 100% entries for the run). The projections already count the window hours, so they need only the first part.
    // Where the cycle count covers the run (below), the normal % is the cycle count's: the run's credit is what the cell made at 100% less what the cycles
    // at the normal % would have made in the same span, which is what the generation there already holds, so nothing is counted twice.
    // A past calculation (asOf) sees only what had run by then: a run still on then counts up to then, its hours in proportion.
    const scEndMs = typeof asOfMs === 'undefined' ? Date.now() : asOfMs;
    const ratedPpmPer24h = params.gallons > 0 && params.swgLbsPerDay > 0 ? (params.swgLbsPerDay * 1_000_000) / (params.gallons * 8.34) : 0;
    const scRuns = (params.superChlorRuns || readSuperChlorRuns()).filter(r => r && isFinite(r.startMs) && r.startMs < scEndMs).map(r => {
        const end = typeof r.endMs === 'number' && r.endMs <= scEndMs ? r.endMs : scEndMs;
        const fullEnd = typeof r.endMs === 'number' ? r.endMs : scEndMs;
        let ph = typeof r.poweredHours === 'number' && isFinite(r.poweredHours) ? Math.max(0, r.poweredHours) : 0;
        if (fullEnd > end && fullEnd > r.startMs) ph *= (end - r.startMs) / (fullEnd - r.startMs);
        ph = Math.min(ph, (end - r.startMs) / 3600000);
        return { s: r.startMs, e: end, ph, inProgress: !(typeof r.endMs === 'number' && r.endMs <= scEndMs) };
    }).filter(r => r.e > r.s);
    const isRunEntry = (ev: SwgEvent, r: { s: number; e: number }) => ev.source === 'poolmath' && ev.pct >= 99 && ev.ts.getTime() >= r.s - LOCAL_SWG_MATCH_MS && ev.ts.getTime() < r.e;
    const scRunsIn = (a: Date, b: Date) => scRuns.filter(r => r.e > a.getTime() && r.s < b.getTime());

    // The cycle count: from the first line of the chlorinator's power log (data/chlorinatorPowerLog.jsonl), each hour is credited with what the cell
    // really made, counted by its cycles (see AutoSwgCycleCount.ts), in place of the % over the run window. That takes in the restarts (a fresh on-period
    // each), a power-off part way through an on-period, and power outside the window. The % of a cycle is the SWG entry in effect at its start, without
    // PoolMath's 100% entries for super chlorinate runs (the run is credited separately, above). Hours before the log begins keep the run window. Power drops
    // njsPC never saw leave no lines and are not counted (stall lines, cause "stall", count like any off/on; see AutoSwgCycleCount.ts). A past calculation (asOf) sees only the
    // events logged by then. Only what was made is counted this way; the % for the future is still worked out from the run window.
    const cyc = params.chlorCycle;
    const cycleOn = !!cyc && cyc.cycleHours > 0 && ratedPpmPer24h > 0;
    const powerEvents: PowerEvent[] = cycleOn ? (params.powerEvents || readPowerEvents(typeof cyc.id === 'number' && cyc.id >= 0 ? cyc.id : undefined))
        .filter(e => e && isFinite(e.t) && e.t <= scEndMs).slice().sort((x, y) => x.t - y.t) : [];
    const cycleSince = powerEvents.length ? powerEvents[0].t : Infinity;
    const cycleSettings = cycleOn ? { cycleHours: cyc.cycleHours, restartsOnPower: cyc.restartsOnPower !== false, burstFirst: cyc.burstFirst !== false } : undefined;
    const normalSwgEvents = scRuns.length ? swgEvents.filter(ev => !scRuns.some(r => isRunEntry(ev, r))) : swgEvents;
    const normalPctAt = (ms: number): number => { const ev = swgEventAt(normalSwgEvents, new Date(ms)); return ev ? ev.pct : 0; };
    // Clock hours in which the cell reported a fault (CELL_FAULT: low flow, very low salt, high current, low voltage, low water temperature) count nothing, as
    // in the cell usage and the Model Bench. An hour's line is written when it ends, so a past calculation sees only the hours that had ended by then.
    const faultHours: number[] = cycleOn ? (params.faultHours || (params.powerEvents ? [] : readFaultHours(typeof cyc.id === 'number' && cyc.id >= 0 ? cyc.id : undefined)))
        .filter(h => isFinite(h) && h + 3600000 <= scEndMs).slice().sort((x, y) => x - y) : [];
    const cycleGen = (a: number, b: number): number => b > a ? cycleGenerationPpm(powerEvents, a, b, cycleSettings, normalPctAt, ratedPpmPer24h, faultHours) : 0;
    // What the SWG made over [a, b]: for a burn interval (spread evenly over the day before the power log, as before; an interval that reaches into the log
    // counts its part before the log by the run window, the same basis as the cycles) ...
    const genInterval = (a: Date, b: Date): number => {
        const c = Math.max(a.getTime(), Math.min(b.getTime(), cycleSince));
        if (c >= b.getTime()) return generatedBetween(swgEvents, a, b);
        return swgGeneratedSinceLastReading(swgEvents, a, new Date(c), swgStart, params.timezone) + cycleGen(c, b.getTime());
    };
    // ... and since a reading (the run window before the power log).
    const genSince = (a: Date, b: Date): number => {
        const c = Math.max(a.getTime(), Math.min(b.getTime(), cycleSince));
        return swgGeneratedSinceLastReading(swgEvents, a, new Date(c), swgStart, params.timezone) + cycleGen(c, b.getTime());
    };

    // what the runs add over [a, b] beyond the SWG entries: `interval` for the burn intervals, otherwise for a projection (the SWG part weighted by `weight`)
    const superChlorCredit = (a: Date, b: Date, mode: 'interval' | 'projection', weight: number = 1): number => {
        if (!(ratedPpmPer24h > 0)) return 0;
        let total = 0;
        for (const r of scRunsIn(a, b)) {
            const s0 = Math.max(r.s, a.getTime()), e0 = Math.min(r.e, b.getTime());
            if (e0 <= s0) continue;
            // the part before the power log (credited against the SWG entries, as before) and the part the cycle count covers
            const m = Math.max(s0, Math.min(e0, cycleSince));
            if (m > s0) {
                const s = new Date(s0), e = new Date(m);
                const full = ratedPpmPer24h * r.ph * ((m - s0) / (r.e - r.s)) / 24;
                if (mode === 'interval') {
                    // the normal % is lost only for the powered hours inside the run window (taken to fall there first); powered hours outside it get the
                    // full rate with nothing taken off, since the normal % makes nothing then. An interval that reaches into the power log counts its
                    // part before the log by the run window (genInterval), so that is what the entries hold for this part.
                    const normalEvents = swgEvents.filter(ev => !isRunEntry(ev, r));
                    const windowBasis = b.getTime() > cycleSince;
                    const held = windowBasis ? swgGeneratedSinceLastReading(swgEvents, s, e, swgStart, params.timezone) : generatedBetween(swgEvents, s, e);
                    const heldNormal = windowBasis ? swgGeneratedSinceLastReading(normalEvents, s, e, swgStart, params.timezone) : generatedBetween(normalEvents, s, e);
                    const windowHours = dailyWindowOverlapHours(s, e, swgStart, swgHours, params.timezone);
                    const poweredHere = r.ph * ((m - s0) / (r.e - r.s));
                    const lostShare = windowHours > 0 ? Math.min(1, poweredHere / windowHours) : 0;
                    total += full - held + heldNormal - lostShare * swgGeneratedSinceLastReading(normalEvents, s, e, swgStart, params.timezone);
                }
                else total += full - weight * swgGeneratedSinceLastReading(swgEvents, s, e, swgStart, params.timezone);
            }
            if (e0 > m) {
                const full = ratedPpmPer24h * r.ph * ((e0 - m) / (r.e - r.s)) / 24;
                total += full - (mode === 'interval' ? 1 : weight) * cycleGen(m, e0);
            }
        }
        return total;
    };

    // Time-weighted running average FC consumption over the last windowDays.
    const anomalyTolerance = anomalyToleranceOf(params.fcAnomalyTolerancePpm);
    // Before the first SWG entry there is no record of what the SWG was doing, and the output is treated as
    // zero -- so an interval that starts there would show a stretch with no chlorine generation. It is left
    // out of the average (the bad number would otherwise pass straight through to the burn rate).
    const firstSwgMs = swgEvents[0].ts.getTime();
    const intervals: TestInterval[] = testIntervals(fcEvents, {
        generated: genInterval, added: (t1, t2) => addedBetween(t1, t2) + superChlorCredit(t1, t2, 'interval'), dayEquivalents: dayEquivalents,
        superChlorIn: (t1, t2) => scRunsIn(t1, t2).length > 0, tolerance: anomalyTolerance, firstSwgMs: firstSwgMs
    });

    if (params.onIntervals) params.onIntervals(intervals.map(iv => ({ t1: iv.t1, t2: iv.t2, gen: iv.gen, added: iv.added, rise: iv.rise, days: iv.days, perDay: iv.perDay, suspect: iv.suspect })));

    const rightNow = params.asOf ? new Date(params.asOf) : new Date();
    return {
        params, rationale, swgStart, swgStop, swgHours, asOfMs, fcEvents, poolMathSwgEvents, cyaEvents, tempEvents, swgMerge, swgEvents, ratingNote, daylight,
        dayEquivalents, dateAfterDayEquivalents, additions, creditAdditions, addedBetween, ratedPpmPer24h, scRuns, cyc, powerEvents, cycleSince, cycleSettings,
        normalSwgEvents, faultHours, cycleGen, genInterval, genSince, superChlorCredit, anomalyTolerance, firstSwgMs, intervals, rightNow
    };
}

// Step 2: where FC is now and the burn. The built-in projection (the running average, the weighting and its taper: today's hedges), and the active
// model's numbers in its place when one is chosen; the shadow model's numbers; the misses the range for the next test is drawn from.
async function belief(t: SwgTestSet) {
    const {
        params, rationale, swgStart, swgStop, swgHours, asOfMs, fcEvents, poolMathSwgEvents, tempEvents, swgMerge, swgEvents, daylight,
        dayEquivalents, additions, creditAdditions, addedBetween, ratedPpmPer24h, scRuns, cyc, cycleSince, cycleSettings,
        normalSwgEvents, faultHours, cycleGen, genSince, superChlorCredit, firstSwgMs, intervals, rightNow
    } = t;
    // The running average as it stood at `end`, from the readings logged by then (intervals that end after it are not known yet). The live
    // calculation uses it at rightNow; the range for the next test (below) uses it at each past reading, which is what a calculation run then
    // would have used -- the same walk-forward the Projection Accuracy report does with a full calculation per reading.
    const averageAsOf = (end: Date) => {
        const endMs = end.getTime();
        let start = new Date(endMs - params.windowDays * 86400000);
        // Require at least MIN_FC_READINGS_IN_WINDOW readings so the average spans
        // more than a single interval. If the configured window (which ends at
        // calculation time) holds fewer, reach back to the Nth-most-recent reading.
        const known = fcEvents.filter(e => e.ts.getTime() <= endMs);
        const inWindow = known.filter(e => e.ts.getTime() >= start.getTime()).length;
        const extended = inWindow < MIN_FC_READINGS_IN_WINDOW && known.length >= MIN_FC_READINGS_IN_WINDOW;
        if (extended) start = known[known.length - MIN_FC_READINGS_IN_WINDOW].ts;
        const overlap = (iv: { t1: Date; t2: Date }): number => {
            const clipStart = new Date(Math.max(iv.t1.getTime(), start.getTime()));
            const clipEnd = new Date(Math.min(iv.t2.getTime(), endMs));
            return clipEnd.getTime() > clipStart.getTime() ? dayEquivalents(clipStart, clipEnd) : 0;
        };
        let total = 0, covered = 0, uncovered = 0;
        const flagged: typeof intervals = [];
        for (const iv of intervals) {
            if (iv.t2.getTime() > endMs || iv.t2.getTime() <= start.getTime()) continue;
            const overlapDays = overlap(iv);
            if (overlapDays <= 0) continue;
            if (iv.uncovered) { uncovered++; continue; } // no SWG record behind it
            if (iv.suspect) { flagged.push(iv); continue; } // left out of the average -- see fcAnomalyNote
            total += iv.perDay * overlapDays;
            covered += overlapDays;
        }
        // The flagged intervals only protect the average from a bad number. If they are ALL the window
        // holds there is nothing else to average, and assuming no consumption at all would be worse, so
        // keep them (and say so in the note).
        let kept = false;
        if (covered === 0 && flagged.length) {
            kept = true;
            for (const iv of flagged) { const o = overlap(iv); total += iv.perDay * o; covered += o; }
        }
        return { windowStart: start, windowExtended: extended, overlapOf: overlap, weightedTotal: total, coveredDays: covered, suspects: flagged, uncoveredLeftOut: uncovered, anomalyKept: kept };
    };
    const liveAverage = averageAsOf(rightNow);
    const { windowStart, windowExtended, overlapOf, weightedTotal, coveredDays, suspects, uncoveredLeftOut, anomalyKept } = liveAverage;
    const windowDaysUsed = windowExtended ? (rightNow.getTime() - windowStart.getTime()) / 86400000 : params.windowDays;
    const firstSwgLabel = formatLocalDateTime(new Date(firstSwgMs), params.timezone);
    if (coveredDays === 0 && uncoveredLeftOut > 0) {
        // Everything in the window predates the SWG record: there is nothing to base a burn rate on, and
        // assuming none would recommend as though the pool used no chlorine.
        throw new Error(`None of the FC intervals in the averaging window has an SWG record behind it (the first SWG entry, in PoolMath or the local log, is ${firstSwgLabel}), so consumption can't be estimated yet. Log the SWG % in PoolMath (or let SWG Assist log it) and check again after a few more FC readings.`);
    }
    // Average over the time actually spanned by consecutive FC readings. The
    // stretch since the last reading has no measured consumption, so dividing by
    // the whole window would understate the rate.
    let avgPerDay = coveredDays > 0 ? weightedTotal / coveredDays : 0;
    // Captured verbatim (not just re-derived from avgConsumptionPpmPerDay) so a
    // dashboard tile can show exactly this sentence without duplicating the
    // windowDays/fcEvents.length/swgEvents.length formatting logic itself.
    const windowLabel = windowExtended ? windowDaysUsed.toFixed(1) : `${params.windowDays}`;
    const windowRange = `${formatLocalDateTime(windowStart, params.timezone)} to ${formatLocalDateTime(rightNow, params.timezone)} ${params.timezone}`;
    const extensionNote = windowExtended
        ? `; window extended back from ${params.windowDays} days because it held fewer than ${MIN_FC_READINGS_IN_WINDOW} FC readings`
        : '';
    const avgConsumptionSummary = `Running ${windowLabel}-day average FC consumption (${windowRange}${extensionNote}): ${avgPerDay.toFixed(2)} ppm/day (from ${fcEvents.length} FC readings, ${swgEvents.length} SWG log entries).`;
    rationale.push(avgConsumptionSummary);
    if (uncoveredLeftOut > 0) rationale.push(`${uncoveredLeftOut} FC interval${uncoveredLeftOut === 1 ? '' : 's'} in the averaging window start before the first SWG entry (${firstSwgLabel}) and ${uncoveredLeftOut === 1 ? 'was' : 'were'} left out of the average, since what the SWG was doing then isn't on record.`);
    let fcAnomalyNote: string | undefined;
    if (suspects.length) {
        // About how much 10% liquid chlorine would account for the unexplained rise at this pool volume.
        const oz = (ppm: number) => Math.round(ppm * params.gallons * 3785.411784 / (0.10 * 1_000_000) / 29.5735295625);
        const parts = suspects.map(s => `${formatLocalDateTime(s.t1, params.timezone)} to ${formatLocalDateTime(s.t2, params.timezone)}: FC rose ${s.rise.toFixed(1)} ppm, ${(-s.consumed).toFixed(1)} ppm more than the SWG output and logged additions explain (about ${oz(-s.consumed)} oz of 10% liquid chlorine)`);
        const lead = anomalyKept
            ? `${suspects.length === 1 ? 'An interval looks' : `${suspects.length} intervals look`} suspect because FC rose more than the SWG and logged chlorine can explain, but nothing else in the averaging window was available, so ${suspects.length === 1 ? 'it was' : 'they were'} kept in the average`
            : `${suspects.length === 1 ? 'An interval was' : `${suspects.length} intervals were`} left out of the average because FC rose more than the SWG and logged chlorine can explain`;
        fcAnomalyNote = `${lead} -- ${parts.join('; ')}. If you added chlorine, log it in PoolMath as Liquid Chlorine; if a reading is wrong, correct or delete it there. The next check picks the change up.`;
        rationale.push(`NOTE: ${fcAnomalyNote}`);
    }
    if (creditAdditions) {
        const inWindow = additions.filter(x => x.ts.getTime() >= windowStart.getTime());
        if (inWindow.length) rationale.push(`Liquid chlorine additions credited as FC added: ${inWindow.map(x => `${formatLocalDateTime(x.ts, params.timezone)} +${chlorineAdditionPpm(x, params.gallons).toFixed(2)} ppm`).join('; ')}.`);
    }
    const superChlorShown = scRuns.filter(r => r.e >= windowStart.getTime()).map(r => {
        const fullPpm = ratedPpmPer24h * r.ph / 24;
        const creditPpm = superChlorCredit(new Date(r.s), new Date(r.e), 'interval');
        rationale.push(`Super chlorinate ${formatLocalDateTime(new Date(r.s), params.timezone)}-${r.inProgress ? 'now (still on)' : formatLocalDateTime(new Date(r.e), params.timezone)}: +${fullPpm.toFixed(2)} ppm credited (${r.ph.toFixed(1)} h at 100%${Math.abs(fullPpm - creditPpm) >= 0.005 ? `, in place of the ${(fullPpm - creditPpm).toFixed(2)} ppm the SWG % entries hold for that time` : ''}).`);
        return { start: new Date(r.s).toISOString(), end: r.inProgress ? undefined : new Date(r.e).toISOString(), poweredHours: Math.round(r.ph * 100) / 100, fullPpm: Math.round(fullPpm * 100) / 100, creditPpm: Math.round(creditPpm * 100) / 100, inProgress: r.inProgress };
    });
    let cycleCount: { since: string; cyclePpm: number; windowPpm: number } | undefined;
    if (cycleSince < rightNow.getTime()) {
        const from = new Date(Math.max(cycleSince, windowStart.getTime()));
        const cyclePpm = cycleGen(from.getTime(), rightNow.getTime());
        const windowPpm = swgGeneratedSinceLastReading(normalSwgEvents, from, rightNow, swgStart, params.timezone);
        cycleCount = { since: from.toISOString(), cyclePpm: Math.round(cyclePpm * 100) / 100, windowPpm: Math.round(windowPpm * 100) / 100 };
        rationale.push(`Generation since ${formatLocalDateTime(from, params.timezone)} counted from the power log (${cyc.cycleHours}-h cycles, current ${cycleSettings.burstFirst ? 'first' : 'last'}): ${cyclePpm.toFixed(2)} ppm vs ${windowPpm.toFixed(2)} ppm by the run window.`);
        const faulted = faultHours.filter(h => h + 3600000 > from.getTime() && h < rightNow.getTime()).length;
        if (faulted) rationale.push(`${faulted} hour${faulted === 1 ? '' : 's'} in which the cell reported a fault (not generating) ${faulted === 1 ? 'is' : 'are'} not credited.`);
    }
    if (daylight) rationale.push(`Daylight weighting: day length ${daylight.dayHours.toFixed(1)}h (${params.sunriseTime}-${params.sunsetTime} ${params.timezone}); ${(daylight.share * 100).toFixed(0)}% of a day's FC consumption counted as daytime (${daylight.auto ? `the night burn is taken as ${daylight.ratio} of the day rate` : 'configured'}). Whole 24h blocks count as one day; only the partial block is weighted.`);
    if (swgMerge.localUsed > 0) {
        rationale.push(`SWG entries: ${swgMerge.localUsed} from the local SWG % change log, ${poolMathSwgEvents.length - swgMerge.replaced} from PoolMath; ${swgMerge.replaced} PoolMath ${swgMerge.replaced === 1 ? 'entry' : 'entries'} within 1h of a local entry ignored in favor of the local one.`);
    }

    // Water temperature adjustment of the burn (off unless asked for): chlorine is used faster in warmer water, so a line is fitted to
    // the window's interval burn rates against the water temperature and the burn is moved along it to the latest temperature. It is
    // used only when the line is clear (BURN_TEMP_MIN_T standard errors from zero, on at least BURN_TEMP_MIN_INTERVALS intervals) and
    // is limited to BURN_TEMP_MAX_ADJUST of the burn. On the pool it was tried on, the temperature barely moved within a window and
    // the adjustment did not improve the projection, which is why it is off; the what-if sweep scores it for yours.
    let burnTempNote: string | undefined;
    if (params.burnTempAdjust === true) {
        const tempAt = (t: Date): number | undefined => {
            let v: number | undefined;
            for (const e of tempEvents) { if (e.ts.getTime() <= t.getTime()) v = e.value; else break; }
            return v;
        };
        const pts: { x: number; y: number; w: number }[] = [];
        for (const iv of intervals) {
            const o = overlapOf(iv);
            if (o <= 0 || iv.uncovered || iv.suspect) continue;
            const a = tempAt(iv.t1), b = tempAt(iv.t2);
            if (typeof a === 'number' && typeof b === 'number') pts.push({ x: (a + b) / 2, y: iv.perDay, w: o });
        }
        const tNow = tempAt(rightNow);
        if (pts.length < BURN_TEMP_MIN_INTERVALS || typeof tNow !== 'number') {
            burnTempNote = `Water temperature adjustment: not applied, only ${pts.length} interval${pts.length === 1 ? '' : 's'} in the averaging window ${pts.length === 1 ? 'has' : 'have'} a water temperature logged at both ends (${BURN_TEMP_MIN_INTERVALS} needed${typeof tNow !== 'number' ? ', and no current temperature is known' : ''}).`;
        }
        else {
            const wSum = pts.reduce((a, p) => a + p.w, 0);
            const mx = pts.reduce((a, p) => a + p.x * p.w, 0) / wSum, my = pts.reduce((a, p) => a + p.y * p.w, 0) / wSum;
            const sxx = pts.reduce((a, p) => a + p.w * (p.x - mx) * (p.x - mx), 0);
            const sxy = pts.reduce((a, p) => a + p.w * (p.x - mx) * (p.y - my), 0);
            if (!(sxx > 0)) burnTempNote = 'Water temperature adjustment: not applied, the water temperature did not change within the averaging window.';
            else {
                const slope = sxy / sxx;
                const resid = pts.reduce((a, p) => a + p.w * Math.pow(p.y - my - slope * (p.x - mx), 2), 0) / wSum;
                const se = Math.sqrt(resid / sxx) * Math.sqrt(pts.length / Math.max(1, pts.length - 2));
                const t = se > 0 ? slope / se : 0;
                if (Math.abs(t) < BURN_TEMP_MIN_T) burnTempNote = `Water temperature adjustment: not applied, the burn does not follow the water temperature clearly enough in the averaging window (${slope >= 0 ? '+' : ''}${slope.toFixed(3)} ppm/day per degree, ${Math.abs(t).toFixed(1)} standard errors from zero; ${BURN_TEMP_MIN_T} needed).`;
                else {
                    const cap = BURN_TEMP_MAX_ADJUST * avgPerDay;
                    const adj = Math.max(-cap, Math.min(cap, slope * (tNow - mx)));
                    avgPerDay += adj;
                    burnTempNote = `Water temperature adjustment: the burn was moved ${adj >= 0 ? '+' : ''}${adj.toFixed(2)} ppm/day for a water temperature of ${tNow} against ${mx.toFixed(1)} on average in the window (${slope >= 0 ? '+' : ''}${slope.toFixed(3)} ppm/day per degree, ${Math.abs(t).toFixed(1)} standard errors from zero).`;
                }
            }
        }
        rationale.push(burnTempNote);
    }

    // SWG capacity. swgLbsPerDay is the manufacturer's rated output at 100% duty
    // over a full 24h day; scale it down to what's actually achievable at 100%
    // duty within the shorter configured run window.
    // The output factor (autoSwg.outputFactor, default 1: the rated output) scales it; 1 leaves every number as it was.
    const outputFactor = outputFactorOf(params.outputFactor);
    const maxDailyPpmAtFull = ppmPerDayAtFullDuty(params.gallons, params.swgLbsPerDay, swgHours) * outputFactor;
    rationale.push(`SWG capacity: ${params.swgLbsPerDay} lbs/day (rated over 24h)${outputFactor !== 1 ? ` x an output factor of ${outputFactor}` : ''} -> ${maxDailyPpmAtFull.toFixed(2)} ppm/day at 100% duty cycle over ${swgHours}h/day (${params.swgStartTime}-${params.swgStopTime} ${params.timezone}).`);
    const generationRecord: AutoSwgGenerationRecord = { ppmPerHourAtFull: swgHours > 0 ? Math.round(maxDailyPpmAtFull / swgHours * 10000) / 10000 : 0, factor: outputFactor, source: 'setting' };

    let recommendedPct = 0;
    if (maxDailyPpmAtFull > 0) {
        recommendedPct = Math.max(0, Math.min(100, (avgPerDay / maxDailyPpmAtFull) * 100));
        rationale.push(`Recommended SWG duty cycle to match ${avgPerDay.toFixed(2)} ppm/day demand: ${recommendedPct.toFixed(1)}%.`);
    } else {
        rationale.push('Recommended SWG duty cycle: cannot compute (check gallons / swgLbsPerDay / run window).');
    }

    // Projected current FC, crediting the actual logged run duration of each SWG
    // rate change since the last FC reading (not the configured capacity window) --
    // see swg_percent_calcv5.py for why run duration matters here. Piecewise across
    // every rate change in [lastFc.ts, rightNow) rather than just the latest one, so
    // e.g. several manual % changes since the last reading are each credited only
    // for the time they were actually in effect.
    const lastFc = fcEvents[fcEvents.length - 1];
    const elapsedDays = (rightNow.getTime() - lastFc.ts.getTime()) / 86400000;
    const latestSwg = swgEvents[swgEvents.length - 1];
    const swgGeneratedSinceReading = genSince(lastFc.ts, rightNow);
    const elapsedEq = dayEquivalents(lastFc.ts, rightNow);
    const baseWeight = typeof params.projectionWeight === 'number' ? Math.max(0, Math.min(1, params.projectionWeight)) : 1;
    const effectiveWeight = projectionWeight(baseWeight, elapsedDays, typeof params.projectionTaperStartDays === 'number' ? params.projectionTaperStartDays : 3,
        typeof params.projectionTaperEndDays === 'number' ? params.projectionTaperEndDays : 0);
    const liquidSinceReading = addedBetween(lastFc.ts, rightNow);
    const superChlorSinceReading = superChlorCredit(lastFc.ts, rightNow, 'projection', effectiveWeight);
    const addedSinceReading = liquidSinceReading + superChlorSinceReading;
    const modelChange = swgGeneratedSinceReading - (avgPerDay * elapsedEq);
    let projectedCurrentFc = lastFc.value + effectiveWeight * modelChange + addedSinceReading;
    const builtInFc = projectedCurrentFc, builtInBurn = avgPerDay, builtInMaint = recommendedPct;
    rationale.push(`Projected current FC: ${projectedCurrentFc.toFixed(2)} ppm (last reading ${lastFc.value} ppm, ${elapsedDays.toFixed(2)} days ago${daylight ? ` = ${elapsedEq.toFixed(2)} days of consumption, daylight-weighted` : ''}; minus ${(avgPerDay * elapsedEq).toFixed(2)} ppm consumed; plus ${swgGeneratedSinceReading.toFixed(2)} ppm generated${liquidSinceReading > 0 ? `; plus ${liquidSinceReading.toFixed(2)} ppm of liquid chlorine added` : ''}${Math.abs(superChlorSinceReading) >= 0.005 ? `; ${superChlorSinceReading >= 0 ? 'plus' : 'minus'} ${Math.abs(superChlorSinceReading).toFixed(2)} ppm for super chlorinate` : ''}${effectiveWeight < 1 ? `; only ${Math.round(effectiveWeight * 100)}% of the modelled change is applied (Projection Weighting${effectiveWeight < baseWeight ? `, reduced because the last reading is ${elapsedDays.toFixed(1)} days old` : ''})` : ''}).`);
    // The active model (SwgAssistEstimator.ts): on a live check with one chosen, its FC now and burn take the place of the built-in ones above for every
    // decision below (range control, the target, Away protection, the storm and outage response, the maintenance %). The built-in numbers are kept in
    // control.builtIn, and the line ahead of the model's run is used for when a hold above the range ends.
    let control: AutoSwgControl | undefined;
    let modelPoints: { t: number; fc: number }[] | undefined;
    if (params.estimator && typeof asOfMs === 'undefined') {
        let choice: EstimateChoice;
        try { choice = await params.estimator({ lastFcMs: lastFc.ts.getTime(), fcNow: builtInFc, burnPerDay: builtInBurn }); }
        catch (err) { choice = { skipped: [{ model: '', reason: `the estimate failed: ${err && err.message}` }] }; }
        const why = choice.skipped.map(x => `${x.model || 'the model'}: ${x.reason}`).join('; ');
        if (choice.input) {
            avgPerDay = choice.input.burnPerDay;
            projectedCurrentFc = choice.input.fcNow;
            if (maxDailyPpmAtFull > 0) recommendedPct = Math.max(0, Math.min(100, (avgPerDay / maxDailyPpmAtFull) * 100));
            modelPoints = Array.isArray(choice.points) ? choice.points : undefined;
            rationale.push(`Active model ${choice.basis || choice.model}: FC now ${projectedCurrentFc.toFixed(2)} ppm and a burn of ${avgPerDay.toFixed(2)} ppm/day (maintenance ${recommendedPct.toFixed(1)}%), in place of the built-in ${builtInFc.toFixed(2)} ppm and ${builtInBurn.toFixed(2)} ppm/day (${builtInMaint.toFixed(1)}%). Everything below is worked out from the model's numbers.${why ? ` Not used first: ${why}.` : ''}`);
        }
        else rationale.push(`NOTE: No model's numbers could be used, so the built-in calculation's are (${why || 'none was chosen'}).`);
        const r2 = (x: number) => Math.round(x * 100) / 100;
        control = {
            model: choice.model, basis: choice.basis, version: choice.version, skipped: choice.skipped.length ? choice.skipped : undefined,
            fcNow: r2(projectedCurrentFc), burnPerDay: r2(avgPerDay), maintenancePct: Math.round(recommendedPct * 10) / 10,
            run: choice.input ? new Date(choice.input.run).toISOString() : undefined,
            builtIn: { fcNow: r2(builtInFc), burnPerDay: r2(builtInBurn), maintenancePct: Math.round(builtInMaint * 10) / 10 }
        };
        if (choice.input && choice.generation) control.generation = choice.generation;
        if (choice.input && choice.trust) control.trust = choice.trust;
    }
    // The shadow model's numbers: worked out now when it is asked like the active model (shadowEstimator), else the ones read before the calculation.
    let shadowIn: ShadowFetch | undefined = params.shadow;
    if (params.shadowEstimator && typeof asOfMs === 'undefined') {
        try { shadowIn = await params.shadowEstimator({ lastFcMs: lastFc.ts.getTime(), fcNow: builtInFc, burnPerDay: builtInBurn }); }
        catch (err) { shadowIn = { model: (shadowIn && shadowIn.model) || 'the shadow model', fallback: `its estimate failed: ${err && err.message}` }; }
    }

    // How far the projection has missed the tests that followed it (for the range where the next test is likely to read, worked out in decision;
    // the walk-forward is explained there). Worked out here, with the projection it scores; it changes nothing above.
    const rangeTaperStart = typeof params.projectionTaperStartDays === 'number' ? params.projectionTaperStartDays : 3;
    const rangeTaperEnd = typeof params.projectionTaperEndDays === 'number' ? params.projectionTaperEndDays : 0;
    const rangeMisses: number[] = [];
    for (const iv of intervals) {
        const gap = (iv.t2.getTime() - iv.t1.getTime()) / 86400000;
        if (iv.t1.getTime() < lastFc.ts.getTime() - FC_RANGE_LOOKBACK_DAYS * 86400000 || iv.uncovered || iv.suspect || gap < 0.1 || gap > 14) continue;
        const asOfThen = new Date(iv.t2.getTime() - 60000);
        const then = averageAsOf(asOfThen);
        if (!(then.coveredDays > 0)) continue;   // a calculation then would have had nothing to average (the report skips it too)
        const elapsedThen = (asOfThen.getTime() - iv.t1.getTime()) / 86400000;
        const generatedThen = genSince(iv.t1, asOfThen);
        const weightThen = projectionWeight(baseWeight, elapsedThen, rangeTaperStart, rangeTaperEnd);
        const projectedRise = weightThen * (generatedThen - (then.weightedTotal / then.coveredDays) * dayEquivalents(iv.t1, asOfThen)) + addedBetween(iv.t1, asOfThen) + superChlorCredit(iv.t1, asOfThen, 'projection', weightThen);
        rangeMisses.push(projectedRise - iv.rise);
    }
    // The belief record: FC now before the storm and outage response, from today's hedges (no spread yet). 'uncertainty' is not in this build.
    const beliefRecord: AutoSwgBeliefRecord = { fcNow: Math.round(projectedCurrentFc * 100) / 100, source: 'hedges' };
    if (params.beliefMode === 'uncertainty') { beliefRecord.requested = 'uncertainty'; beliefRecord.fallback = 'uncertainty mode is not in this build'; }
    return {
        avgPerDay, recommendedPct, maxDailyPpmAtFull, projectedCurrentFc, builtInFc, builtInBurn, control, modelPoints, shadowIn, lastFc, elapsedDays, latestSwg,
        swgGeneratedSinceReading, baseWeight, effectiveWeight, addedSinceReading, modelChange, averageAsOf, windowStart, windowExtended, weightedTotal, coveredDays,
        avgConsumptionSummary, fcAnomalyNote, superChlorShown, cycleCount, burnTempNote, rangeMisses, beliefRecord, generationRecord
    };
}

// Step 3: the % from the belief. The storm and outage response, the range for the next test, the target or range control, Away, the stale-FC floor
// and the storm cap, and the result.
function decision(t: SwgTestSet, b: SwgBelief): AutoSwgResult {
    const {
        params, rationale, swgStart, swgStop, swgHours, asOfMs, fcEvents, cyaEvents, swgMerge, swgEvents, ratingNote, dayEquivalents, dateAfterDayEquivalents,
        additions, scRuns, powerEvents, cycleSince, cycleSettings, faultHours, rightNow
    } = t;
    const {
        avgPerDay, recommendedPct, maxDailyPpmAtFull, builtInFc, builtInBurn, control, modelPoints, shadowIn, lastFc, elapsedDays, latestSwg,
        swgGeneratedSinceReading, baseWeight, effectiveWeight, addedSinceReading, modelChange, averageAsOf, windowStart, windowExtended, weightedTotal, coveredDays,
        avgConsumptionSummary, fcAnomalyNote, superChlorShown, cycleCount, burnTempNote, rangeMisses
    } = b;
    let projectedCurrentFc = b.projectedCurrentFc;
    // With the last reading this old, the projection is mostly extrapolation from an
    // average -- worth saying so rather than presenting it with the same confidence as one
    // anchored to a recent test.
    let staleFcNote: string | undefined;
    if (elapsedDays >= STALE_FC_DAYS) {
        staleFcNote = `The last FC reading is ${elapsedDays.toFixed(1)} days old, so the projected FC (${projectedCurrentFc.toFixed(2)} ppm) is mostly extrapolation from the average consumption -- log a fresh FC test in PoolMath for a more reliable result.`;
        rationale.push(`NOTE: ${staleFcNote}`);
    }

    // A fall in the chlorinator's salt reading means the pool was diluted (rain, or water removed and refilled), and FC was diluted with it: that
    // part of the FC lost is not consumption, so the burn average over this stretch may run a little high. That errs on the safe side (more
    // chlorine), and a credit for it is not made until it can be checked against logged water changes; this only says so.
    let saltNote: string | undefined;
    if (params.saltDrop && typeof asOfMs === 'undefined') {
        const sd = params.saltDrop;
        saltNote = `${saltDropText(sd, params.timezone)}, which usually means the pool was diluted (rain, or water removed and refilled). Some of the FC lost over that time may be dilution and not consumption, so the burn average may run a little high. Nothing is adjusted for it.`;
        rationale.push(`NOTE: ${saltNote}`);
    }

    // The storm response. A fall in salt means FC was diluted by about the same fraction (less a little for the noise in the salt reading). With a
    // recent FC reading the person can simply test, so it is only reported. With a stale one it is estimated and, when the response is on and has
    // not used up its limits, taken off the projected FC. That only ever raises the % (more chlorine, the safe miss), and nothing happens if FC is
    // still projected above the target. It covers dilution only, not the chlorine that debris and organics consume.
    let stormApplied = false;
    let stormLossPpm = 0;               // FC taken off the projection for dilution and outages, so the % the plan would have used without it can be found
    // Only a fall since the last FC reading counts: dilution before it is already in that reading (on the 2026-11 trip the salt reading fell before
    // the last test, and that fall taken off the projection again ran the SWG 10 points higher for days). The earlier level is therefore taken from
    // the time of the reading on (stormSaltDrop, found by the caller with recentDrop's sinceMs); a drop given only as saltDrop is used only when its
    // earlier level is from after the reading.
    const stormDrop = stormSaltDropFor(params, lastFc.ts.getTime());
    if (params.saltDrop && saltNote && !stormDrop && typeof asOfMs === 'undefined' && staleFcNote)
        saltNote += ` The fall was before the last FC reading (${formatLocalDateTime(lastFc.ts, params.timezone)}), which already includes it, so the storm response does not take it off the projection.`;
    if (stormDrop && saltNote && typeof asOfMs === 'undefined') {
        const fraction = Math.max(0, stormDrop.pct - STORM_SALT_NOISE_PCT);
        const lossPpm = projectedCurrentFc * fraction;
        const since = stormDrop === params.saltDrop ? '' : ` Since the last FC reading: ${saltDropText(stormDrop, params.timezone)}.`;
        if (lossPpm >= STORM_MIN_LOSS_PPM) {
            if (!staleFcNote) saltNote += `${since} With the last FC reading ${STALE_FC_DAYS} days old or more, this would be taken as about ${lossPpm.toFixed(1)} ppm of FC lost to dilution; a fresh test is better.`;
            else if (!params.storm || !params.storm.apply) saltNote += `${since} That is about ${lossPpm.toFixed(1)} ppm of FC (${(fraction * 100).toFixed(0)}% of ${projectedCurrentFc.toFixed(1)} ppm). The storm response is not acting on it (it is off, or its limits are used up), so the projection is unchanged.`;
            else {
                projectedCurrentFc -= lossPpm;
                stormLossPpm += lossPpm;
                stormApplied = true;
                saltNote += `${since} Because the last FC reading is ${elapsedDays.toFixed(1)} days old, the projected FC was lowered by about ${lossPpm.toFixed(1)} ppm (${(fraction * 100).toFixed(0)}% dilution) to ${projectedCurrentFc.toFixed(2)} ppm, so the SWG runs a little higher until FC is back at the target (at most ${params.storm.maxExtraPct} points above the maintenance %).`;
            }
        }
    }
    if (saltNote && typeof asOfMs === 'undefined') {
        const at = rationale.findIndex(x => x.indexOf(`NOTE: The chlorinator's salt reading`) === 0);
        if (at >= 0) rationale[at] = `NOTE: ${saltNote}`;
    }

    // An outage meant no chlorine was made for as long as it lasted inside the run window, but the projection (and the maintenance floor behind it) assumes the
    // SWG ran. The chlorine it would have made then, at the % that was set, is the shortfall; taking it off the projected FC raises the % until FC is back at
    // the target, within the same cap. Only with a stale last reading, and only for outages that cost something (a short blip does not).
    if (params.storm && params.outages && params.outages.length && staleFcNote && typeof asOfMs === 'undefined') {
        let lost = 0;
        for (const o of params.outages) {
            // the hours the cycle count covers already have the outage in them (the power log shows njsPC down as power off)
            const a = Math.max(new Date(o.from).getTime(), lastFc.ts.getTime()), b = Math.min(new Date(o.to).getTime(), rightNow.getTime(), cycleSince);
            if (b > a) lost += swgGeneratedSinceLastReading(swgEvents, new Date(a), new Date(b), swgStart, params.timezone);
        }
        if (lost >= OUTAGE_MIN_LOSS_PPM) {
            projectedCurrentFc -= lost;
            stormLossPpm += lost;
            stormApplied = true;
            const outageNote = `njsPC was not running for part of the time since the last FC reading (${params.outages.length} outage${params.outages.length === 1 ? '' : 's'}), so the SWG missed about ${lost.toFixed(1)} ppm of chlorine in its run window. The projected FC was lowered by that to ${projectedCurrentFc.toFixed(2)} ppm, so the SWG runs a little higher until FC is back at the target (at most ${params.storm.maxExtraPct} points above the maintenance %).`;
            rationale.push(`NOTE: ${outageNote}`);
        }
    }

    // Where the next FC test is likely to read: the projection plus or minus how far it has recently missed the readings that followed it,
    // grown a little with the age of the last reading. This is for display only (range control decides from the projection and the band,
    // not from this range). Each interval between two readings in the last FC_RANGE_LOOKBACK_DAYS is projected as a calculation run a minute
    // before its second reading would have projected it: from its first reading, with the running average as it stood then (averageAsOf),
    // the weighting for that gap and the SWG output credited the same way as the live projection. That is the walk-forward the Projection
    // Accuracy report scores. Scoring old intervals with today's average instead made every interval from a time when the burn was
    // different look like a large miss (2 ppm/day in the summer against 0.5 in November gave +/-5 where the projection missed by about
    // +/-2). Not replayed: the optional water temperature adjustment, the storm and outage corrections (a past calculation does not apply
    // them either). Intervals left out of the average (before the SWG record, or flagged as suspect) are left out here too.
    const rangeSpread = fcRangeHalfWidth(rangeMisses, elapsedDays);
    const projectedFcRange = {
        low: Math.max(0, projectedCurrentFc - rangeSpread.halfWidth), high: projectedCurrentFc + rangeSpread.halfWidth, sd: rangeSpread.sd, halfWidth: rangeSpread.halfWidth,
        basis: rangeSpread.basis, intervals: rangeMisses.length
    };
    rationale.push(`Where the next FC test is likely to read (about 90%): ${projectedFcRange.low.toFixed(1)} to ${projectedFcRange.high.toFixed(1)} ppm, the projection plus or minus ${rangeSpread.halfWidth.toFixed(1)} ppm. ${projectedFcRange.basis === 'history' ? `9 in 10 of the tests over the last ${FC_RANGE_LOOKBACK_DAYS} days (${rangeMisses.length} intervals) read within ${rangeSpread.baseHalfWidth.toFixed(1)} ppm of what the projection said a minute before them, each projected with the average and weighting in use then${rangeSpread.halfWidth > rangeSpread.baseHalfWidth + 0.05 ? `; it is widened a little because the last reading is ${elapsedDays.toFixed(1)} days old` : ''}. Part of the miss is the test itself and part real day-to-day differences in consumption (sun, rain, temperature).` : `There are too few intervals in the last ${FC_RANGE_LOOKBACK_DAYS} days to measure that, so a typical value was used.`}`);

    const rationaleMark = rationale.length;   // range control replaces what the point target says from here on (see below)
    // What to aim at. If there's an in-flight target and the projected FC is still within
    // its stray threshold of the configured target, stay on course for it: same FC, same
    // deadline, only the % gets re-worked from fresh data. Otherwise start a new target
    // from the configured FC, in the above/below window that applies to where the
    // projected FC is.
    let targetFc = params.targetFc;
    let targetDays: number;
    let targetDate: Date;
    let refreshed = false;
    let longerDeadlineNote: string | undefined;
    const inFlight = params.inFlight;
    const strayedBy = Math.abs(projectedCurrentFc - params.targetFc);
    if (inFlight && strayedBy <= inFlight.strayPpm) {
        refreshed = true;
        targetFc = inFlight.targetFc;
        targetDate = inFlight.targetDate;
        targetDays = (targetDate.getTime() - rightNow.getTime()) / 86400000;
        const when = `${formatLocalDateTime(targetDate, params.timezone)} ${params.timezone}`;
        if (isFinite(inFlight.strayPpm)) rationale.push(`Projected current FC is within ${inFlight.strayPpm} ppm of the ${params.targetFc} ppm target: refreshing against the original ${targetFc} ppm target by ${when} (same deadline as the last apply).`);
        else rationale.push(`Refreshed against the original target of ${targetFc} ppm by ${when} (same deadline as the last apply, recalculated with fresh PoolMath data).`);
        // A deadline kept from an earlier apply can be much further out than the Run Periods to Target setting, for instance after it was moved out when FC started
        // well above the target. Say so, since the setting is not what is being used here.
        const keptAbove = projectedCurrentFc > params.targetFc;
        const configuredKept = keptAbove ? params.targetPeriodsAbove : params.targetPeriodsBelow;
        if (swgHours > 0 && typeof configuredKept === 'number' && isFinite(configuredKept)) {
            const periodsLeft = runWindowHoursBetween(rightNow, targetDate, swgStart, swgStop, params.timezone) / swgHours;
            const setting = Math.max(0.5, configuredKept);
            if (periodsLeft > setting + 0.25) longerDeadlineNote = `The deadline in force (${when}) is ${periodsLeft.toFixed(1)} run periods away, longer than your ${setting} run period${Math.abs(setting - 1) < 0.005 ? '' : 's'} setting for FC ${keptAbove ? 'above' : 'below'} target. It was set at an earlier check (a deadline is pushed out when consumption alone needs longer to bring FC to the target) and is kept while FC stays within ${isFinite(inFlight.strayPpm) ? inFlight.strayPpm + ' ppm' : 'range'} of the target. Check Now starts a new target with your setting.`;
        }
    }
    else {
        const above = projectedCurrentFc > params.targetFc;
        if (inFlight) rationale.push(`Projected current FC is ${strayedBy.toFixed(2)} ppm ${above ? 'above' : 'below'} the ${params.targetFc} ppm target, more than the ${inFlight.strayPpm} ppm new-target-date threshold: starting a new target date instead of refreshing the old one.`);
        const configuredPeriods = above ? params.targetPeriodsAbove : params.targetPeriodsBelow;
        const periods = typeof configuredPeriods === 'number' && isFinite(configuredPeriods) ? Math.max(0.5, configuredPeriods) : 1;   // half a run period at least
        // N run periods: the deadline is when the SWG's own on-time since now adds up to N run windows (a window already running counts for what is left of it)
        targetDate = swgHours > 0 ? deadlineAfterRunHours(rightNow, periods * swgHours, swgStart, swgStop, params.timezone) : new Date(rightNow.getTime() + periods * 86400000);
        targetDays = (targetDate.getTime() - rightNow.getTime()) / 86400000;
        rationale.push(`Projected current FC is ${above ? 'above' : 'at or below'} the ${params.targetFc} ppm target: using the ${periods}-run-period window for FC ${above ? 'above' : 'below'} target, which ends ${formatLocalDateTime(targetDate, params.timezone)} (when the SWG has been on for ${periods} run window${periods === 1 ? '' : 's'}).`);
    }

    // FC that starts well ABOVE the target may not burn down to it by the deadline even with
    // the SWG off. Rather than aim at a date the target can't be reached by, move the target
    // date out to when consumption alone is projected to bring FC down to it (the SWG then
    // just stays off until then). Never moves a deadline earlier.
    let targetInfo: string | undefined;
    let targetDateExtended = false;
    const burnShortOfTarget = projectedCurrentFc - (avgPerDay * dayEquivalents(rightNow, targetDate)) > targetFc + 0.005;
    // A target that is being kept (the projected FC is within the new-target-date threshold of it) is kept as it is: close enough counts. Only
    // a target that was abandoned for a new one, because the FC strayed further than the threshold, has its date moved out; otherwise the date of
    // a kept target would slide out at every check while no one tests, and the step to the maintenance % would never arrive.
    if (burnShortOfTarget && refreshed) {
        const gapDays = avgPerDay > 0 ? (projectedCurrentFc - targetFc) / avgPerDay : undefined;
        targetInfo = `FC is projected at ${projectedCurrentFc.toFixed(2)} ppm, ${(projectedCurrentFc - targetFc).toFixed(2)} ppm above the ${targetFc} ppm target but within the ${inFlight && isFinite(inFlight.strayPpm) ? inFlight.strayPpm + ' ppm ' : ''}new-target-date threshold, so the deadline (${formatLocalDateTime(targetDate, params.timezone)} ${params.timezone}) holds${typeof gapDays !== 'undefined' ? `, although consumption alone (${avgPerDay.toFixed(2)} ppm/day) would take about ${gapDays.toFixed(1)} days to reach it` : ''}. The SWG isn't needed and is held at 0% until then, then steps to the maintenance %.`;
        rationale.push(`NOTE: ${targetInfo}`);
    }
    else if (burnShortOfTarget) {
        const origWindow = `${Math.round(targetDays * 10) / 10} day${Math.round(targetDays * 10) / 10 === 1 ? '' : 's'}`;
        const origDate = targetDate;
        const head = `FC is projected at ${projectedCurrentFc.toFixed(2)} ppm, ${(projectedCurrentFc - targetFc).toFixed(2)} ppm above the ${targetFc} ppm target.`;
        if (avgPerDay > 0) {
            const daysToTarget = (projectedCurrentFc - targetFc) / avgPerDay;
            targetDays = daysToTarget;
            targetDate = dateAfterDayEquivalents(rightNow, daysToTarget);
            targetDateExtended = true;
            targetInfo = `${head} At the projected burn of ${avgPerDay.toFixed(2)} ppm/day it should reach the target in about ${daysToTarget.toFixed(1)} days, later than the ${origWindow} to the original deadline (${formatLocalDateTime(origDate, params.timezone)}) -- so the target date is moved to ${formatLocalDateTime(targetDate, params.timezone)}, and the SWG isn't needed and is held at 0% until then.`;
        }
        else targetInfo = `${head} No FC consumption was measured, so there's no burn rate to project when it will reach the target; the SWG isn't needed and is held at 0%.`;
        rationale.push(`NOTE: ${targetInfo}`);
    }

    if (longerDeadlineNote) rationale.push(`NOTE: ${longerDeadlineNote}`);
    // Duty cycle needed to reach targetFc in targetDays.
    const targetHours = targetDays * 24;
    // FC a little high is the safer miss, and an old reading is a less certain place to start from, so the target is raised by a margin that
    // grows with the age of the last reading (see AutoSwgParams.overshootPpmPerDay). Only the % that reaches the target uses it.
    let targetMarginPpm = typeof params.overshootPpmPerDay === 'number' && params.overshootPpmPerDay > 0 ? Math.min(OVERSHOOT_MARGIN_CAP_PPM, params.overshootPpmPerDay * elapsedDays) : 0;
    if (params.away && params.away.active) {
        const normal = params.away.normalTargetFc;
        const normalText = params.away.normalTargetText || `Target FC of ${normal} ppm`;
        rationale.push(`Away protection is on: the target in force is the vacation target of ${params.targetFc} ppm${typeof normal === 'number' && normal !== params.targetFc ? `, not your normal ${normalText}, which applies again when Away protection ends` : ''}.`);
    }
    else if (params.away && params.away.endedNote) rationale.push(`Away protection ended: ${params.away.endedNote}`);
    if (targetMarginPpm >= 0.05) rationale.push(`Aiming ${targetMarginPpm.toFixed(2)} ppm above the ${targetFc} ppm target, because the last FC reading is ${elapsedDays.toFixed(1)} days old (${params.overshootPpmPerDay} ppm per day, at most ${OVERSHOOT_MARGIN_CAP_PPM} ppm).`);
    // Consumption over the period in day equivalents (the night counts for less) and the SWG hours that really fall inside it. For whole days these are
    // simply the days and the days of run windows; for a part of a day (a half-day target) they follow the clock, so a period that holds the whole run
    // window plans differently from one that holds none of it.
    let periodDayEquivalents = dayEquivalents(rightNow, targetDate);
    let runHoursInPeriod = runWindowHoursBetween(rightNow, targetDate, swgStart, swgStop, params.timezone);
    // The target is a floor, and FC is lowest just before the SWG starts. If the deadline falls where no SWG run lies between it and the next start (the evening,
    // overnight or early morning), FC keeps falling after the deadline, so the aim at the deadline is raised by what that costs: the maintenance output until the
    // next start, less the consumption until then (a deadline inside the run window gains from the rest of the run). Not used when the date was moved out (the SWG
    // stays off until FC burns down to the target) or when it is turned off.
    let troughAddPpm = 0;
    if (params.troughFloor !== false && !targetDateExtended && swgHours > 0 && maxDailyPpmAtFull > 0) {
        const nextStart = nextRunStartAfter(targetDate, swgStart, params.timezone);
        const maintenancePerHour = (recommendedPct / 100) * (maxDailyPpmAtFull / swgHours);
        const after = maintenancePerHour * runWindowHoursBetween(targetDate, nextStart, swgStart, swgStop, params.timezone) - avgPerDay * dayEquivalents(targetDate, nextStart);
        if (after < 0) troughAddPpm = Math.min(TROUGH_MAX_ADD_PPM, -after);
        if (troughAddPpm >= 0.05) rationale.push(`Aiming ${troughAddPpm.toFixed(2)} ppm higher at the ${formatLocalDateTime(targetDate, params.timezone)} deadline, so FC stays at or above the ${targetFc} ppm target until the SWG starts again at ${formatLocalDateTime(nextStart, params.timezone)} (that much is used between them).`);
    }
    const neededPpm = (targetFc + targetMarginPpm + troughAddPpm - projectedCurrentFc) + (avgPerDay * periodDayEquivalents);
    const producibleAtFull = swgHours > 0 ? (maxDailyPpmAtFull / swgHours) * runHoursInPeriod : 0;
    // how many run periods the target period holds (a kept target counts what is left of it)
    const periodsInTarget = swgHours > 0 ? runHoursInPeriod / swgHours : targetDays;
    rationale.push(`The target period is ${Math.round(targetHours * 10) / 10}h on the clock and holds ${periodsInTarget.toFixed(2)} run period${Math.abs(periodsInTarget - 1) < 0.005 ? '' : 's'} (the SWG on for ${runHoursInPeriod.toFixed(1)}h, ${params.swgStartTime}-${params.swgStopTime}); consumption over it is about ${periodDayEquivalents.toFixed(2)} days' worth.`);
    let recommendedPctForTarget = recommendedPct;
    let targetWarning: string | undefined;
    if (!(producibleAtFull > 0) && neededPpm > 0) {
        targetWarning = `No SWG run time falls inside this ${Math.round(targetHours * 10) / 10}-hour target period (the SWG runs ${params.swgStartTime}-${params.swgStopTime}), so it cannot add chlorine in it. Lengthen the run periods to target so the period holds a run, or change the target.`;
        rationale.push(`WARNING: ${targetWarning}`);
    }
    if (producibleAtFull > 0) {
        const unclampedPct = (neededPpm / producibleAtFull) * 100;
        recommendedPctForTarget = Math.max(0, Math.min(100, unclampedPct));
        if (neededPpm <= 0) rationale.push(`Already at/above ${targetFc} ppm target given ongoing consumption.`);
        else rationale.push(`Recommended SWG duty cycle to reach ${targetFc} ppm FC at the deadline${troughAddPpm >= 0.05 ? ` and keep it at or above ${targetFc} ppm until the SWG next starts (the ${troughAddPpm.toFixed(2)} ppm aim above)` : ''}, ${Math.round(targetHours * 10) / 10}h away: ${recommendedPctForTarget.toFixed(1)}%.`);
        // The glide note above is written before the margin above the target is known; when that margin leaves a small % to run, say so instead of "0%".
        if (typeof targetInfo === 'string' && roundDutyCyclePct(recommendedPctForTarget) > 0) {
            const heldPct = roundDutyCyclePct(recommendedPctForTarget);
            targetInfo = targetInfo.replace(/([Tt])he SWG isn't needed and is held at 0%/, (_m, t) => `${t}he SWG only has to cover the small margin above the target, so it is held at about ${heldPct}%`);
        }
        // The % above is capped at 100, so if even that isn't enough the target can't be hit
        // in the window -- say so, and how long it would really take, rather than leaving a
        // capped number that quietly reads like a plan that works.
        if (unclampedPct > 100.5) {
            const window = `${Math.round(periodsInTarget * 100) / 100} run period${Math.abs(periodsInTarget - 1) < 0.005 ? '' : 's'}`;
            const netGainPerDay = maxDailyPpmAtFull - avgPerDay;
            const gap = targetFc - projectedCurrentFc;
            // Before changing the target: how many SWG hours per run period would reach it at 100%. The SWG makes the same amount in each hour it runs, so the hours
            // needed scale with what is needed. The SWG runs when its schedule does (and the pump with it), so the suggestion is to extend that run window.
            let extendHint = '';
            if (swgHours > 0 && periodsInTarget > 0 && neededPpm > 0) {
                const hoursNeeded = (neededPpm / (maxDailyPpmAtFull / swgHours)) / periodsInTarget;
                if (hoursNeeded <= 24) extendHint = ` Before changing the target, consider extending the SWG run window (the schedule it runs on): about ${(Math.ceil(hoursNeeded * 2) / 2).toFixed(1)} hours per run period at 100% would reach it within ${window}, against ${swgHours.toFixed(1)} hours now.`;
                else extendHint = ` Even running 24 hours a day at 100% would not reach it within ${window}, so lengthen the run periods to target or lower the target.`;
            }
            if (netGainPerDay > 0 && gap > 0) targetWarning = `Even at 100%, the SWG can't bring FC from a projected ${projectedCurrentFc.toFixed(2)} ppm up to the ${targetFc} ppm target within ${window} -- at 100% it would take about ${(gap / netGainPerDay).toFixed(1)} run periods. The recommendation is capped at 100%.${extendHint}`;
            else targetWarning = `Even at 100%, the SWG (${maxDailyPpmAtFull.toFixed(2)} ppm/day) can't outpace the ${avgPerDay.toFixed(2)} ppm/day of consumption, so FC will not reach the ${targetFc} ppm target within ${window}, or at all, at this rate. The recommendation is capped at 100%.${extendHint}`;
            rationale.push(`WARNING: ${targetWarning}`);
        }
    }

    // Range control (SwgAssistBand.ts): keep FC between a low and a high value instead of steering to one target. Everything above has worked out the maintenance %, the projected
    // FC and the burn; this decides the % from them and replaces what the point target said. One run period ahead is the horizon for a boost, as for a new target.
    let bandResult: BandDecision | undefined;
    let shadowOut: Partial<ShadowResult> | undefined;
    if (params.band && !(params.away && params.away.active) && swgHours > 0 && maxDailyPpmAtFull > 0) {
        try {
            const band = params.band;
            const boostPeriods = typeof band.boostPeriods === 'number' && band.boostPeriods >= 0.5 ? band.boostPeriods : 1;
            const bandDeadline = deadlineAfterRunHours(rightNow, boostPeriods * swgHours, swgStart, swgStop, params.timezone);
            const bandEq = dayEquivalents(rightNow, bandDeadline);
            const bandRun = runWindowHoursBetween(rightNow, bandDeadline, swgStart, swgStop, params.timezone);
            const bandMargin = typeof params.overshootPpmPerDay === 'number' && params.overshootPpmPerDay > 0 ? Math.min(OVERSHOOT_MARGIN_CAP_PPM, params.overshootPpmPerDay * elapsedDays) : 0;
            // The peak cap needs the hours the SWG is on, and the burn, from now to the end of the next (or current) run window: that is when FC peaks.
            let peakRunHours = 0, peakDayEq = 0;
            if (band.peakCap === true) {
                const winLen = durationHours(swgStart, swgStop);
                const winStart = nextRunStartAfter(new Date(rightNow.getTime() - winLen * 3600000), swgStart, params.timezone);
                const winEnd = new Date(winStart.getTime() + winLen * 3600000);
                peakRunHours = runWindowHoursBetween(rightNow, winEnd, swgStart, swgStop, params.timezone);
                peakDayEq = dayEquivalents(rightNow, winEnd);
            }
            const recentReadings = fcEvents.filter(e => e.ts.getTime() <= rightNow.getTime()).slice(-3).map(e => e.value);
            const bandIn = {
                peakCap: band.peakCap === true, peakRunHours: peakRunHours, peakDayEq: peakDayEq, integral: typeof band.integral === 'number' ? band.integral : 0, recentReadings: recentReadings,
                scaledBias: band.scaledBias === true, lastReading: lastFc.value, highHoldDays: typeof band.highHoldDays === 'number' ? band.highHoldDays : 0,
                projectedFc: projectedCurrentFc, avgPerDay: avgPerDay, elapsedDays: elapsedDays, low: band.low, high: band.high,
                trim: typeof band.trim === 'number' ? band.trim : 0.2, biasPerDay: typeof band.biasPerDay === 'number' ? band.biasPerDay : 0.05,
                guardPerDay: typeof band.guardPerDay === 'number' ? band.guardPerDay : 0.3, guardCap: typeof band.guardCap === 'number' ? band.guardCap : 2,
                maintenancePct: recommendedPct, marginPpm: bandMargin, periodDayEq: bandEq, periodRunHours: bandRun, boostPeriods: boostPeriods,
                ppmPerHourAtFull: maxDailyPpmAtFull / swgHours, coasting: band.coasting === true
            };
            const decision = bandDecision(bandIn);
            if (shadowIn && shadowIn.input) {
                const inp = shadowIn.input;
                const off = sameReading(inp, lastFc.ts.getTime());
                if (off) shadowOut = { fallback: off };
                else {
                    try {
                        const maint = Math.max(0, Math.min(100, (inp.burnPerDay / maxDailyPpmAtFull) * 100));
                        const sd = bandDecision(Object.assign({}, bandIn, { projectedFc: inp.fcNow, avgPerDay: inp.burnPerDay, maintenancePct: maint }));
                        shadowOut = { pct: roundDutyCyclePct(sd.pct), mode: sd.mode, fcNow: Math.round(inp.fcNow * 100) / 100, burnPerDay: Math.round(inp.burnPerDay * 100) / 100, maintenancePct: Math.round(maint * 10) / 10,
                            run: new Date(inp.run).toISOString(), fromReadingAt: new Date(inp.fromReading.t).toISOString(), basis: inp.basis };
                    }
                    catch (err) { shadowOut = { fallback: `range control with its numbers failed: ${err && err.message}` }; }
                }
            }
            rationale.splice(rationaleMark);
            rationale.push(`FC range control: keeping FC between ${band.low} and ${band.high} ppm. ${decision.note}`);
            bandResult = decision;
            targetFc = decision.middle;
            targetDate = bandDeadline;
            targetDays = (bandDeadline.getTime() - rightNow.getTime()) / 86400000;
            refreshed = false;
            targetWarning = undefined;
            targetInfo = undefined;
            targetDateExtended = false;
            longerDeadlineNote = undefined;
            troughAddPpm = 0;
            targetMarginPpm = bandMargin;
            periodDayEquivalents = bandEq;
            runHoursInPeriod = bandRun;
            recommendedPctForTarget = decision.pct;
        }
        catch (err) { logger.warn(`SWG Assist: range control failed, using the target instead: ${err && err.message}`); }
    }

    // Away protection with the Trip Maintenance Multiplier: no glide to the vacation target. The % is the maintenance % times the multiplier, held flat for the
    // trip, with the storm and outage extra on top. The maintenance % is taken from the average as it stood at the newest FC reading, not at this moment: with
    // no one testing, the window would otherwise slide past the readings and the % drift while away (Away protection ends on the next reading anyway). The
    // water temperature adjustment, when on, is carried over in proportion. The extra makes up what the storm or outage took off the projection over
    // targetPeriodsBelow run periods, within storm.maxExtraPct points, and the step back to the flat % at that deadline ends it.
    // The burn and maintenance % as of the newest FC reading, and a suggested Trip Maintenance Multiplier, on every check (so they can be shown before Away
    // protection is turned on). The suggestion is the highest running average at any reading over the last AWAY_SUGGEST_LOOKBACK_DAYS days over the burn at the
    // newest reading, plus AWAY_SUGGEST_MARGIN, rounded up to the next 0.5 and held to 1 to 3. Only on a live check: the reports that re-run the calculation at
    // past times (asOf: Projection Accuracy, Tune, the what-if sweep) don't use it, and the scan would slow them by about a fifth.
    let awayBasis: AutoSwgResult['awayBasis'];
    let burnAtReading = avgPerDay, maintAtReadingRaw = 0;
    if (maxDailyPpmAtFull > 0) {
        const atReading = averageAsOf(lastFc.ts);
        const liveRaw = coveredDays > 0 ? weightedTotal / coveredDays : 0;
        const readingRaw = atReading.coveredDays > 0 ? atReading.weightedTotal / atReading.coveredDays : liveRaw;
        burnAtReading = liveRaw > 0 ? avgPerDay * (readingRaw / liveRaw) : readingRaw;
        maintAtReadingRaw = Math.max(0, Math.min(100, (burnAtReading / maxDailyPpmAtFull) * 100));
    }
    if (maxDailyPpmAtFull > 0 && typeof asOfMs === 'undefined') {
        const atReading = averageAsOf(lastFc.ts);
        const readingRaw = atReading.coveredDays > 0 ? atReading.weightedTotal / atReading.coveredDays : (coveredDays > 0 ? weightedTotal / coveredDays : 0);
        let peak = readingRaw, peakAt = lastFc.ts;
        for (const e of fcEvents) {
            if (e.ts.getTime() > lastFc.ts.getTime() || e.ts.getTime() < lastFc.ts.getTime() - AWAY_SUGGEST_LOOKBACK_DAYS * 86400000) continue;
            const then = averageAsOf(e.ts);
            if (!(then.coveredDays > 0)) continue;
            const v = then.weightedTotal / then.coveredDays;
            if (v > peak) { peak = v; peakAt = e.ts; }
        }
        const suggested = readingRaw > 0 ? Math.max(1, Math.min(3, Math.ceil((peak / readingRaw) * (1 + AWAY_SUGGEST_MARGIN) * 2 - 1e-9) / 2)) : 3;
        awayBasis = {
            burnPpmPerDay: Math.round(burnAtReading * 100) / 100, maintenancePct: Math.round(maintAtReadingRaw * 10) / 10, asOf: lastFc.ts.toISOString(),
            peakBurnPpmPerDay: Math.round(peak * 100) / 100, peakAt: peakAt.toISOString(), suggestedMultiplier: suggested
        };
    }

    // Away protection with the Trip Maintenance Multiplier: no glide to the vacation target. The % is the maintenance % times the multiplier, held flat for the
    // trip, with the storm and outage extra on top. The maintenance % is taken from the average as it stood at the newest FC reading (above), not at this moment:
    // with no one testing, the window would otherwise slide past the readings and the % drift while away (Away protection ends on the next reading anyway). The
    // water temperature adjustment, when on, is carried over in proportion. The maintenance % is multiplied before rounding: rounding it first turned the small
    // rise as a sunrise-to-sunset run window shortens (the same chlorine needs a slightly higher %) into a step of a whole point times the multiplier.
    // The extra makes up what the storm or outage took off the projection over targetPeriodsBelow run periods, within storm.maxExtraPct points, and the step
    // back to the flat % at that deadline ends it.
    let awayFlat: AutoSwgResult['awayFlat'];
    const awayMult = params.away && params.away.active && typeof params.away.maintMultiplier === 'number' && params.away.maintMultiplier >= 1 ? params.away.maintMultiplier : 0;
    if (awayMult > 0 && swgHours > 0 && maxDailyPpmAtFull > 0) {
        const burn = burnAtReading;
        const maintShown = Math.round(maintAtReadingRaw * 10) / 10;
        const basePct = Math.max(0, Math.min(100, Math.round(maintAtReadingRaw * awayMult)));
        const flatPeriods = Math.max(0.5, typeof params.targetPeriodsBelow === 'number' && params.targetPeriodsBelow > 0 ? params.targetPeriodsBelow : 1);
        let extraPct = 0;
        if (stormApplied && stormLossPpm > 0 && params.storm) extraPct = Math.max(0, Math.min(params.storm.maxExtraPct, (stormLossPpm / (maxDailyPpmAtFull * flatPeriods)) * 100));
        const flatDeadline = deadlineAfterRunHours(rightNow, flatPeriods * swgHours, swgStart, swgStop, params.timezone);
        rationale.splice(rationaleMark);
        rationale.push(`Away protection is on with the Trip Maintenance Multiplier: the SWG runs at the maintenance ${maintShown}% (a burn of ${burn.toFixed(2)} ppm/day, as of the last FC reading at ${formatLocalDateTime(lastFc.ts, params.timezone)}) x ${awayMult} = ${basePct}%, held flat until a new FC reading ends Away protection. The vacation target is not used.`);
        if (extraPct >= 0.05) rationale.push(`The storm or outage response adds ${extraPct.toFixed(1)} points for the ${stormLossPpm.toFixed(2)} ppm it took off the projection (made up over ${flatPeriods} run period${flatPeriods === 1 ? '' : 's'}, at most ${params.storm.maxExtraPct} points), until ${formatLocalDateTime(flatDeadline, params.timezone)}: ${Math.min(100, basePct + extraPct).toFixed(1)}%.`);
        awayFlat = { maintenancePct: maintShown, burnPpmPerDay: Math.round(burn * 100) / 100, multiplier: awayMult, basePct: basePct, extraPct: Math.round(extraPct * 10) / 10, asOf: lastFc.ts.toISOString() };
        targetDate = flatDeadline;
        targetDays = (flatDeadline.getTime() - rightNow.getTime()) / 86400000;
        refreshed = false;
        targetWarning = undefined;
        targetInfo = undefined;
        targetDateExtended = false;
        longerDeadlineNote = undefined;
        troughAddPpm = 0;
        targetMarginPpm = 0;
        periodDayEquivalents = dayEquivalents(rightNow, flatDeadline);
        runHoursInPeriod = runWindowHoursBetween(rightNow, flatDeadline, swgStart, swgStop, params.timezone);
        recommendedPctForTarget = Math.min(100, basePct + extraPct);
    }

    // With the last reading STALE_FC_DAYS or more old, never hold the SWG below the maintenance % (what matches the average consumption).
    // The projection is mostly an average by now, and its taper (projectionTaperStartDays to projectionTaperEndDays) stops crediting any
    // consumption at all, so a glide to a target above the current FC would keep the SWG at 0% -- and push the target date out at every
    // check -- for as long as no one tests, while the pool really keeps using chlorine (a trip of a week or two, for example). Running
    // too high for a while is the safer miss than running out.
    if (staleFcNote && recommendedPctForTarget < recommendedPct) {
        const floorNote = `The last FC reading is ${elapsedDays.toFixed(1)} days old, so the SWG runs at no less than the maintenance ${recommendedPct.toFixed(1)}% (instead of ${recommendedPctForTarget.toFixed(1)}%): holding it lower on an old reading risks FC running out while no one is testing. Log a fresh FC test to go back to gliding toward the target.`;
        rationale.push(`NOTE: ${floorNote}`);
        if (typeof targetInfo !== 'undefined') targetInfo += ` ${floorNote}`;
        recommendedPctForTarget = recommendedPct;
    }

    // However far the storm response lowered the projected FC, it adds at most maxExtraPct points to the % the plan would have used without it. The
    // glide to a target you set, and the maintenance floor, are not limited by it.
    if (stormApplied && params.storm && stormLossPpm > 0 && producibleAtFull > 0 && !bandResult && !awayFlat) {
        const neededWithoutStorm = (targetFc + targetMarginPpm + troughAddPpm - (projectedCurrentFc + stormLossPpm)) + (avgPerDay * periodDayEquivalents);
        let withoutStorm = Math.max(0, Math.min(100, (neededWithoutStorm / producibleAtFull) * 100));
        if (staleFcNote && withoutStorm < recommendedPct) withoutStorm = recommendedPct;
        if (recommendedPctForTarget > withoutStorm + params.storm.maxExtraPct) {
            const capped = Math.min(100, withoutStorm + params.storm.maxExtraPct);
            const capNote = `The storm response adds at most ${params.storm.maxExtraPct} points to the ${withoutStorm.toFixed(1)}% the plan would have used without it: ${capped.toFixed(1)}% instead of ${recommendedPctForTarget.toFixed(1)}%.`;
            rationale.push(`NOTE: ${capNote}`);
            if (typeof targetInfo !== 'undefined') targetInfo += ` ${capNote}`;
            recommendedPctForTarget = capped;
        }
    }

    // What gets recorded as this result's inputs: the parameters, minus the in-flight
    // object (a Date and possibly Infinity -- neither survives being logged as JSON), with
    // the target actually aimed at in place of the configured one.
    const inputsUsed: any = Object.assign({}, params, { targetFc: targetFc, targetDays: targetDays });
    delete inputsUsed.inFlight;
    delete inputsUsed.asOf;
    delete inputsUsed.dataAsOf;
    delete inputsUsed.saltDrop;
    delete inputsUsed.stormSaltDrop;
    delete inputsUsed.stormSaltSince;
    delete inputsUsed.superChlorRuns;
    delete inputsUsed.powerEvents;
    delete inputsUsed.shadow;   // the shadow model's input is recorded in its own log, not in the history's inputs
    delete inputsUsed.shadowEstimator;
    delete inputsUsed.estimator;   // the active model's numbers are recorded in `control`
    delete inputsUsed.faultHours;
    delete inputsUsed.onIntervals;
    delete inputsUsed.storm;

    // Range control holding the SWG at 0% above the range: when the projection falls to the release level, and when the reading is old enough that the hold ends anyway.
    let bandReachAt: Date | undefined, bandStaleAt: Date | undefined, bandStepAt: Date | undefined;
    if (bandResult && bandResult.mode === 'coast' && params.band) {
        // after a test above the top of the range the hold may last up to highHoldDays after it (SwgAssistBand.ts)
        const hd = typeof params.band.highHoldDays === 'number' && params.band.highHoldDays > 0 && lastFc.value > params.band.high ? params.band.highHoldDays : 0;
        bandStaleAt = new Date(lastFc.ts.getTime() + Math.max(BAND_STALE_DAYS, hd) * 86400000);
        bandReachAt = coastReachTime({
            now: rightNow, lastFcTs: lastFc.ts, lastFcValue: lastFc.value, generated: swgGeneratedSinceReading, added: addedSinceReading, avgPerDay: avgPerDay, baseWeight: baseWeight,
            taperStart: typeof params.projectionTaperStartDays === 'number' ? params.projectionTaperStartDays : 3, taperEnd: typeof params.projectionTaperEndDays === 'number' ? params.projectionTaperEndDays : 0,
            level: params.band.high - BAND_RELEASE_PPM, dayEq: dayEquivalents
        });
        // with an active model, its own line says when FC falls to the release level (it reaches 3 days ahead; beyond that it is not known)
        if (modelPoints) {
            const level = params.band.high - BAND_RELEASE_PPM;
            const hit = modelPoints.find(p => p.t >= rightNow.getTime() && p.fc <= level);
            bandReachAt = hit ? new Date(hit.t) : undefined;
        }
        // The step to the maintenance % that runs if no check comes before it (State.ts runAutoSwgStep): when the projection falls to the top of the range, not the
        // point target's deadline a run period away (2026-12-07: FC projected near 14.9 against 7 to 10, with the step a day off). The active model's line when
        // there is one, carried on at its burn past the end of its line; otherwise the built-in projection. At the latest when the hold ends anyway (bandStaleAt).
        const top = params.band.high;
        let topAt: Date | undefined;
        if (modelPoints && modelPoints.length) {
            const hit = modelPoints.find(p => p.t >= rightNow.getTime() && p.fc <= top);
            const last = modelPoints[modelPoints.length - 1];
            if (hit) topAt = new Date(hit.t);
            else if (last && last.fc > top && avgPerDay > 0) topAt = new Date(Math.max(last.t, rightNow.getTime()) + (last.fc - top) / avgPerDay * 86400000);
        }
        else {
            topAt = coastReachTime({
                now: rightNow, lastFcTs: lastFc.ts, lastFcValue: lastFc.value, generated: swgGeneratedSinceReading, added: addedSinceReading, avgPerDay: avgPerDay, baseWeight: baseWeight,
                taperStart: typeof params.projectionTaperStartDays === 'number' ? params.projectionTaperStartDays : 3, taperEnd: typeof params.projectionTaperEndDays === 'number' ? params.projectionTaperEndDays : 0,
                level: top, dayEq: dayEquivalents
            });
        }
        bandStepAt = topAt && topAt.getTime() < bandStaleAt.getTime() ? topAt : bandStaleAt;
        if (bandStepAt.getTime() < rightNow.getTime()) bandStepAt = rightNow;
    }

    // The shadow model's record: its % beside the applied one, or why its numbers were not used. It is not read by anything that sets the SWG.
    let shadow: ShadowResult | undefined;
    if (shadowIn) {
        const so: Partial<ShadowResult> = shadowOut || { fallback: shadowIn.fallback || (bandResult ? 'it gave no control input' : 'range control is not in use (the target mode, or Away protection)') };
        shadow = Object.assign({ model: shadowIn.model, at: rightNow.toISOString() }, so, {
            appliedPct: roundDutyCyclePct(recommendedPctForTarget), appliedMode: bandResult ? bandResult.mode : undefined,
            builtInFcNow: Math.round(builtInFc * 100) / 100, builtInBurnPerDay: Math.round(builtInBurn * 100) / 100,
            drivenBy: control && control.model ? control.basis || control.model : undefined
        });
    }
    return {
        shadow: shadow,
        control: control,
        currentPct: latestSwg.pct,
        recommendedPct: roundDutyCyclePct(recommendedPct),
        recommendedPctForTarget: roundDutyCyclePct(recommendedPctForTarget),
        avgConsumptionPpmPerDay: Math.round(avgPerDay * 100) / 100,
        avgConsumptionSummary,
        avgWindowStart: windowStart.toISOString(),
        avgWindowEnd: rightNow.toISOString(),
        avgWindowExtended: windowExtended,
        projectedCurrentFc: Math.round(projectedCurrentFc * 100) / 100,
        fcModelChange: modelChange,
        fcAdded: addedSinceReading,
        superChlor: superChlorShown.length ? superChlorShown : undefined,
        cycleCount: cycleCount,
        projectionWeight: effectiveWeight,
        projectedFcRange: { low: Math.round(projectedFcRange.low * 100) / 100, high: Math.round(projectedFcRange.high * 100) / 100, sd: Math.round(projectedFcRange.sd * 100) / 100, halfWidth: Math.round(projectedFcRange.halfWidth * 100) / 100, basis: projectedFcRange.basis, intervals: projectedFcRange.intervals },
        targetMarginPpm: Math.round(targetMarginPpm * 100) / 100,
        burnTempNote: burnTempNote,
        saltNote: saltNote,
        stormApplied: stormApplied,
        runHoursInPeriod: Math.round(runHoursInPeriod * 100) / 100,
        periodDayEquivalents: Math.round(periodDayEquivalents * 1000) / 1000,
        troughAddPpm: Math.round(troughAddPpm * 100) / 100,
        stormLossPpm: Math.round(stormLossPpm * 100) / 100,
        projectedFcBeforeStorm: Math.round((projectedCurrentFc + stormLossPpm) * 100) / 100,
        bandMode: bandResult ? bandResult.mode : undefined,
        bandCoasting: bandResult ? bandResult.coasting : undefined,
        bandReachAt: bandReachAt ? bandReachAt.toISOString() : undefined,
        bandStepAt: bandStepAt ? bandStepAt.toISOString() : undefined,
        bandStaleAt: bandStaleAt ? bandStaleAt.toISOString() : undefined,
        awayFlat: awayFlat,
        awayBasis: awayBasis,
        targetFcUsed: targetFc,
        targetDateUsed: targetDate.toISOString(),
        targetDaysUsed: targetDays,
        refreshed: refreshed,
        targetStrayPpm: Math.round(strayedBy * 100) / 100,
        targetThresholdPpm: inFlight && isFinite(inFlight.strayPpm) ? inFlight.strayPpm : undefined,
        targetWarning: targetWarning,
        targetInfo: targetInfo,
        targetDateExtended: targetDateExtended,
        staleFcNote: staleFcNote,
        fcAnomalyNote: fcAnomalyNote,
        ratingNote: ratingNote,
        dataKey: hashString(JSON.stringify([
            fcEvents.map(e => [e.ts.getTime(), e.value]),
            additions.map(a => [a.ts.getTime(), a.percent, Math.round(a.ml)]),
            swgEvents.map(e => [e.ts.getTime(), e.ppmPerDay, e.hrs, e.pct]),
            scRuns.map(r => [r.s, r.inProgress ? 0 : r.e]),
            cycleCount ? [powerEvents.length, powerEvents[powerEvents.length - 1].t, cycleSettings.cycleHours, cycleSettings.restartsOnPower, cycleSettings.burstFirst].concat(faultHours.length ? [faultHours.length, faultHours[faultHours.length - 1]] : []) : 0,
        ])),
        mostRecentFc: { value: lastFc.value, ts: lastFc.ts.toISOString() },
        mostRecentCya: cyaEvents.length ? { value: cyaEvents[cyaEvents.length - 1].value, ts: cyaEvents[cyaEvents.length - 1].ts.toISOString() } : undefined,
        mostRecentSwg: { ppmPerDay: latestSwg.ppmPerDay, hrs: latestSwg.hrs, pct: latestSwg.pct, ts: latestSwg.ts.toISOString(), source: latestSwg.source },
        inputs: inputsUsed,
        swgCapacityPpmPerDay: maxDailyPpmAtFull,
        swgRunHours: swgHours,
        localSwgEntriesUsed: swgMerge.localUsed,
        poolMathSwgEntriesReplaced: swgMerge.replaced,
        rationale,
        belief: b.beliefRecord,
        generation: b.generationRecord,
    };
}

export interface CombinedHistoryEntry {
    ts: string;                  // ISO
    // 'CYA' rows are only the readings where the value changed (plus the first); 'CL' rows are liquid
    // chlorine additions; 'TEMP' rows are the water temperature logged with a test.
    type: 'SWG' | 'FC' | 'CYA' | 'CL' | 'TEMP' | 'SETTINGS';
    source: SwgSource;           // FC readings always come from PoolMath
    pct?: number;                // SWG %
    ppmPerDay?: number;          // SWG: PoolMath-style "X ppm FC" per day
    hrs?: number;                // SWG: run hours
    value?: number;              // FC ppm (FC rows), CYA ppm (CYA rows) or the water temperature (TEMP rows)
    unit?: string;               // TEMP rows: '°F' or '°C', as PoolMath logged it (absent when not known)
    previous?: number;           // CYA rows: the CYA reading before this one, when there was one
    percent?: number;            // CL rows: the chlorine's strength %
    ml?: number;                 // CL rows: the volume added, in mL
    ppm?: number;                // CL rows: the ppm FC it adds to the configured pool volume
    record?: any;                // local SWG entries only: the full history record (inputs/outputs)
    changes?: { setting: string; from: any; to: any }[];   // SETTINGS rows: the SWG Assist settings that changed
    via?: string;                // SETTINGS rows: 'tune' when applied from the Tune dialog
}

// A change to the SWG Assist settings, as listed in the combined history.
export interface SettingsChangeEntry { ts: string; changes: { setting: string; from: any; to: any }[]; via?: string; }

export interface CombinedHistory {
    entries: CombinedHistoryEntry[];      // oldest first
    localSwgEntriesUsed: number;
    poolMathSwgEntriesReplaced: number;   // PoolMath SWG entries left out because a local entry is within an hour
    poolMathError?: string;               // set if PoolMath couldn't be read; entries then hold local data only
    // The CYA readings (oldest first) from the page plus the archive -- not part of `entries`
    // (which hold the FC and SWG rows the history dialog lists), kept for features that want to
    // relate chlorine consumption to the stabilizer level.
    cya?: { ts: string; value: number }[];
    // Liquid chlorine additions (oldest first) from the page plus the archive, with the ppm FC each
    // adds to the configured pool volume (when `gallons` was given) -- likewise kept for features
    // that relate consumption to what was added.
    chlorineAdditions?: { ts: string; percent: number; ml: number; ppm?: number }[];
}

// Older PoolMath history from the background-synced archive (see PoolMathArchive).
export interface ArchivedHistory {
    fc: { ts: Date; value: number }[];
    swg: { ts: Date; ppmPerDay: number; hrs: number; pct: number }[];
    cya: { ts: Date; value: number }[];
    chlorine: ChlorineAddition[];
    temp?: { ts: Date; value: number; unit?: string }[];   // water temperature logged with a test, for the optional burn adjustment and the history's TEMP rows
}

// The SWG % and FC history exactly as a calculation would see it: FC readings
// from PoolMath, and SWG entries from the local log plus PoolMath's, with a
// PoolMath SWG entry dropped when a local one is within an hour of it. If
// PoolMath can't be read, the local SWG entries are still returned.
export async function buildCombinedHistory(params: { shareCode?: string; poolName?: string; gallons?: number }, html?: string, localSwgEntries: LocalSwgEntry[] = [], archive?: () => ArchivedHistory, onPageParsed?: (page: PageReadings) => void, settingsChanges: SettingsChangeEntry[] = []): Promise<CombinedHistory> {
    let fcEvents: FcEvent[] = [];
    let cyaEvents: FcEvent[] = [];
    let chlorine: ChlorineAddition[] = [];
    let tempEvents: { ts: Date; value: number; unit?: string }[] = [];
    let poolMathSwgEvents: SwgEvent[] = [];
    let poolMathError: string;
    try {
        if (!html && !params.shareCode) throw new Error('No PoolMath share code is configured.');
        const parsed = parseCards(html || await fetchHtml(params.shareCode), params.poolName);
        if (onPageParsed) {
            try { onPageParsed(pageReadings(parsed)); }
            catch (err) { logger.warn(`SWG Assist: could not refresh the PoolMath history archive from the page: ${err.message}`); }
        }
        fcEvents = parsed.fcEvents;
        cyaEvents = parsed.cyaEvents;
        chlorine = parsed.chlorineAdditions;
        tempEvents = parsed.tempEvents;
        poolMathSwgEvents = parsed.swgEvents;
    }
    catch (err) { poolMathError = err.message; }
    // Older readings from the background-synced archive that the share page no longer lists.
    // The archive is read only now, after the page read above had its chance to refresh it, and
    // the page's own entry wins when both have one at (nearly) the same time -- so an edited
    // reading isn't listed twice.
    if (archive) {
        const arch = archive();
        const near = (list: { ts: Date }[], t: number) => list.some(e => Math.abs(e.ts.getTime() - t) <= 2 * 60 * 1000);
        fcEvents = [...fcEvents, ...arch.fc.filter(a => !near(fcEvents, a.ts.getTime()))];
        cyaEvents = [...cyaEvents, ...arch.cya.filter(a => !near(cyaEvents, a.ts.getTime()))];
        chlorine = [...chlorine, ...arch.chlorine.filter(a => !near(chlorine, a.ts.getTime()))];
        // Water temperatures: the archive's entry wins here, since only the archive knows the units PoolMath logged them in; a reading
        // only the page has (newer than the archive's last read) takes the units of the archive's latest one.
        const archTemps = arch.temp || [];
        const lastUnit = archTemps.length ? archTemps[archTemps.length - 1].unit : undefined;
        tempEvents = [...archTemps, ...tempEvents.filter(p => !near(archTemps, p.ts.getTime())).map(p => ({ ts: p.ts, value: p.value, unit: lastUnit }))];
        poolMathSwgEvents = [...poolMathSwgEvents, ...arch.swg.filter(a => !near(poolMathSwgEvents, a.ts.getTime())).map(a => ({ ts: a.ts, ppmPerDay: a.ppmPerDay, hrs: a.hrs, pct: a.pct, source: 'poolmath' as SwgSource }))];
    }
    const swgMerge = mergeSwgEvents(poolMathSwgEvents, localSwgEntries);
    const byTime = (a: { ts: string }, b: { ts: string }) => new Date(a.ts).getTime() - new Date(b.ts).getTime();
    const cya = cyaEvents.map(e => ({ ts: e.ts.toISOString(), value: e.value })).sort(byTime);
    const chlorineAdditions = chlorine.slice().sort((a, b) => a.ts.getTime() - b.ts.getTime())
        .map(a => ({ ts: a.ts.toISOString(), percent: a.percent, ml: a.ml, ppm: params.gallons > 0 ? chlorineAdditionPpm(a, params.gallons) : undefined }));
    // Only the CYA readings that show a change (and the first, as the starting value) get a row.
    const cyaRows: CombinedHistoryEntry[] = [];
    cya.forEach((c, i) => {
        if (i === 0 || c.value !== cya[i - 1].value) cyaRows.push({ ts: c.ts, type: 'CYA', source: 'poolmath', value: c.value, previous: i > 0 ? cya[i - 1].value : undefined });
    });
    const entries: CombinedHistoryEntry[] = [
        ...fcEvents.map(e => ({ ts: e.ts.toISOString(), type: 'FC' as const, source: 'poolmath' as SwgSource, value: e.value })),
        ...swgEventsToEntries(swgMerge.events),
        ...cyaRows,
        ...chlorineAdditions.map(a => ({ ts: a.ts, type: 'CL' as const, source: 'poolmath' as SwgSource, percent: a.percent, ml: a.ml, ppm: a.ppm })),
        ...tempEvents.map(t => ({ ts: t.ts.toISOString(), type: 'TEMP' as const, source: 'poolmath' as SwgSource, value: t.value, unit: t.unit })),
        ...settingsChanges.map(c => ({ ts: c.ts, type: 'SETTINGS' as const, source: 'local-manual' as SwgSource, changes: c.changes, via: c.via })),
    ].sort(byTime);
    return { entries, localSwgEntriesUsed: swgMerge.localUsed, poolMathSwgEntriesReplaced: swgMerge.replaced, poolMathError, cya, chlorineAdditions };
}

// Readings from before the SWG record starts have no SWG output to work from, so intervals around
// them can't be scored. Returns the first reading index k that can be: its previous reading has at
// least three covered intervals behind it. Infinity when there are no SWG entries at all.
function firstScorableReading(fc: FcEvent[], swgEvents: SwgEvent[], local: LocalSwgEntry[]): number {
    const times = [...swgEvents.map(e => e.ts.getTime()), ...local.map(e => new Date(e.ts).getTime())].filter(t => isFinite(t));
    if (!times.length) return Infinity;
    const first = Math.min(...times);
    const idx = fc.findIndex(e => e.ts.getTime() >= first);
    return idx < 0 ? Infinity : idx + 4;
}

// One FC reading and what the algorithm projected for that moment from only the data logged before it.
export interface ProjectionAccuracyRow {
    ts: string;                        // the FC reading's time
    previousTs: string;                // the reading the projection started from
    days: number;                      // days between them
    measured: number;                  // the FC actually measured
    projected: number;                 // the projected FC just before that reading
    error: number;                     // projected - measured (positive = projected too high)
    avgConsumptionPpmPerDay: number;   // the burn rate the projection used
    previous: number;                  // the FC at the previous reading
    modelChange: number;               // the modelled change since then, before weighting
    added: number;                     // liquid chlorine logged since then (ppm)
    rangeLow?: number;                 // where the next test was expected to read (about 90%), as projected at the time
    rangeHigh?: number;
}

// A target an apply aimed at, and the FC measured nearest its deadline.
export interface TargetTrackingRow {
    appliedAt: string;
    targetFc: number;
    targetDate: string;
    passed: boolean;                   // the deadline is behind us
    nearest?: { ts: string; value: number; offsetHours: number };
    difference?: number;               // nearest.value - targetFc
}

// A projection weighting and its gap taper (taperEnd 0 = no taper).
export interface WeightingChoice { weight: number; taperStart: number; taperEnd: number; }

export interface ProjectionAccuracy {
    rows: ProjectionAccuracyRow[];     // oldest first
    summary: { count: number; meanAbsError?: number; rmse?: number; bias?: number; within1?: number; within2?: number;
        // What the error numbers leave out. biasSe is the standard error of bias (a bias smaller than about twice it is not distinguishable
        // from none). coveragePct is how often the measured FC fell inside the range shown with each projection (the range is meant to hold
        // about 90%). fellShortPct and ranHighPct are how often the measured FC was more than 1 ppm below / above the projection: the costly
        // miss for a pool that would rather run high than low, and its opposite.
        biasSe?: number; coveragePct?: number; fellShortPct?: number; ranHighPct?: number;
        byGap: { label: string; count: number; meanAbsError?: number }[];
        unchangedMae?: number;         // error of the no-model baseline "FC is what it was at the last reading"
        skill?: number;                // 1 - meanAbsError / unchangedMae (positive = better than the baseline)
        weighting: { current: WeightingChoice; best?: WeightingChoice; suggested?: WeightingChoice; maeCurrent?: number; maeBest?: number; maeSuggested?: number };
        // The readings since the tuning settings last changed -- the ones they weren't tuned on, so an honest
        // read of how they are doing.
        sinceChange?: { since: string; count: number; meanAbsError?: number; unchangedMae?: number; bias?: number } };
    targets: TargetTrackingRow[];      // oldest first
    skipped: number;                   // readings that couldn't be scored (long gaps, too little history)
    history?: { readings: number; from?: string; archived: number };   // the FC readings available (page plus archive) and how many came from the archive
}

// How well the algorithm predicts FC, checked against what was measured: for each FC reading in
// the last `lookbackDays`, re-run the calculation as of a minute before it -- with only the data
// logged by then and today's settings -- and compare the projected FC with the measured one. Also
// matches each apply's target FC and deadline with the FC measured nearest the deadline.
// Limits: it reads the share page (so only what the page lists), and uses today's run window and
// sunrise/sunset for past days.
// `onProgress`, if given, is told after each calculation how many of the readings to score are done (Tune shows it while it runs).
export async function buildProjectionAccuracy(params: AutoSwgParams, options: { lookbackDays: number; html?: string; localSwgEntries?: LocalSwgEntry[]; historyRecords?: any[]; tuningChangedAt?: string; archive?: ArchivedHistory; onProgress?: (phase: string, done: number, total: number) => void }): Promise<ProjectionAccuracy> {
    const html = options.html || await fetchHtml(params.shareCode);
    const parsedPage = parseWithArchive(html, params.poolName, options.archive);
    const fc = parsedPage.fcEvents;
    const minK = firstScorableReading(fc, parsedPage.swgEvents, options.localSwgEntries || []);
    const from = Date.now() - options.lookbackDays * 86400000;
    const rows: ProjectionAccuracyRow[] = [];
    let skipped = 0;
    // how many readings the loop below will calculate (the same tests as in it), for the progress report
    let total = 0, done = 0;
    for (let k = Math.max(1, minK); k < fc.length; k++) {
        const days = (fc[k].ts.getTime() - fc[k - 1].ts.getTime()) / 86400000;
        if (fc[k].ts.getTime() >= from && days >= 0.1 && days <= 14) total++;
    }
    if (options.onProgress) options.onProgress('accuracy', 0, total);
    for (let k = 1; k < fc.length; k++) {
        const t1 = fc[k - 1].ts, t2 = fc[k].ts;
        if (t2.getTime() < from) continue;
        if (k < minK) { skipped++; continue; } // no SWG record behind this reading yet
        const days = (t2.getTime() - t1.getTime()) / 86400000;
        if (days < 0.1 || days > 14) { skipped++; continue; }
        // One calculation per reading takes a few hundred ms on a Raspberry Pi and none of it awaits anything, so without this the whole loop (about 35 s for a
        // Tune) holds njsPC's event loop: REM's relay latches expire (the pump drops) and the serial port times out. Let everything else run between them.
        await yieldToEventLoop();
        try {
            done++;
            const r = await computeRecommendation(Object.assign({}, params, { inFlight: undefined, asOf: new Date(t2.getTime() - 60000) }), html, options.localSwgEntries || [], undefined, options.archive);
            if (options.onProgress) options.onProgress('accuracy', done, total);
            if (!r.mostRecentFc || r.mostRecentFc.ts !== t1.toISOString()) { skipped++; continue; }
            rows.push({
                ts: t2.toISOString(), previousTs: t1.toISOString(), days: Math.round(days * 100) / 100,
                measured: fc[k].value, projected: r.projectedCurrentFc, error: Math.round((r.projectedCurrentFc - fc[k].value) * 100) / 100,
                avgConsumptionPpmPerDay: r.avgConsumptionPpmPerDay,
                previous: fc[k - 1].value, modelChange: r.fcModelChange, added: r.fcAdded,
                rangeLow: r.projectedFcRange.low, rangeHigh: r.projectedFcRange.high,
            });
        }
        catch (err) { skipped++; if (options.onProgress) options.onProgress('accuracy', done, total); } // too little history before this reading
    }
    const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
    const round2 = (v: number | undefined) => typeof v === 'number' ? Math.round(v * 100) / 100 : undefined;
    const abs = rows.map(r => Math.abs(r.error));
    const meanError = (mean(rows.map(r => r.error)) || 0) as number;
    const bucket = (label: string, lo: number, hi: number) => {
        const e = rows.filter(r => r.days >= lo && r.days < hi).map(r => Math.abs(r.error));
        return { label, count: e.length, meanAbsError: round2(mean(e)) };
    };
    const summary = {
        count: rows.length,
        meanAbsError: round2(mean(abs)),
        rmse: rows.length ? round2(Math.sqrt(mean(rows.map(r => r.error * r.error)))) : undefined,
        bias: round2(mean(rows.map(r => r.error))),
        biasSe: rows.length > 1 ? round2(Math.sqrt(mean(rows.map(r => Math.pow(r.error - meanError, 2))) / (rows.length - 1))) : undefined,
        coveragePct: rows.length ? Math.round(100 * rows.filter(r => typeof r.rangeLow === 'number' && r.measured >= r.rangeLow && r.measured <= r.rangeHigh).length / rows.length) : undefined,
        fellShortPct: rows.length ? Math.round(100 * rows.filter(r => r.measured < r.projected - 1).length / rows.length) : undefined,
        ranHighPct: rows.length ? Math.round(100 * rows.filter(r => r.measured > r.projected + 1).length / rows.length) : undefined,
        within1: rows.length ? Math.round(100 * abs.filter(e => e <= 1).length / rows.length) : undefined,
        within2: rows.length ? Math.round(100 * abs.filter(e => e <= 2).length / rows.length) : undefined,
        byGap: [bucket('under 2 days', 0, 2), bucket('2 to 5 days', 2, 5), bucket('5 to 14 days', 5, 15)],
        unchangedMae: undefined as number | undefined,
        skill: undefined as number | undefined,
        sinceChange: undefined as { since: string; count: number; meanAbsError?: number; unchangedMae?: number; bias?: number } | undefined,
        weighting: {
            current: {
                weight: typeof params.projectionWeight === 'number' ? params.projectionWeight : 1,
                taperStart: typeof params.projectionTaperStartDays === 'number' ? params.projectionTaperStartDays : 3,
                taperEnd: typeof params.projectionTaperEndDays === 'number' ? params.projectionTaperEndDays : 0,
            },
        } as { current: WeightingChoice; best?: WeightingChoice; suggested?: WeightingChoice; maeCurrent?: number; maeBest?: number; maeSuggested?: number },
    };
    if (rows.length) {
        // What would each weighting of the modelled change have scored on these same readings? The suggestion
        // shrinks the best one toward 0.5 until there are plenty of readings, since a few dozen is thin.
        // The taper (weight falling to zero for long gaps) is chosen from a few candidates, and only when it
        // beats no taper by a clear margin.
        const maeAt = (c: WeightingChoice) => mean(rows.map(r => Math.abs(r.previous + projectionWeight(c.weight, r.days, c.taperStart, c.taperEnd) * r.modelChange + r.added - r.measured))) as number;
        const tapers: [number, number][] = [[3, 0], [3, 8], [4, 10], [2, 6], [5, 12]];
        let best: WeightingChoice = { weight: 0, taperStart: 3, taperEnd: 0 }, bestMae = Infinity;
        for (let i = 0; i <= 20; i++) {
            for (const [ts, te] of tapers) {
                const c = { weight: i / 20, taperStart: ts, taperEnd: te };
                const m = maeAt(c);
                if (m < bestMae - 1e-9) { bestMae = m; best = c; }
            }
        }
        const w = rows.length / (rows.length + 30);
        const weight = Math.round((w * best.weight + (1 - w) * 0.5) * 20) / 20;
        let suggested: WeightingChoice = { weight, taperStart: 3, taperEnd: 0 };
        const noTaper = maeAt(suggested);
        for (const [ts, te] of tapers.slice(1)) {
            const c = { weight, taperStart: ts, taperEnd: te };
            if (maeAt(c) < maeAt(suggested) - 1e-9) suggested = c;
        }
        if (maeAt(suggested) > noTaper * 0.97) suggested = { weight, taperStart: 3, taperEnd: 0 }; // not clearly better: no taper
        const unchanged = mean(rows.map(r => Math.abs(r.previous - r.measured))) as number;
        summary.unchangedMae = round2(unchanged);
        summary.skill = round2(1 - (summary.meanAbsError as number) / unchanged);
        summary.weighting = { current: summary.weighting.current, best, suggested, maeCurrent: summary.meanAbsError, maeBest: round2(bestMae), maeSuggested: round2(maeAt(suggested)) };
    }

    if (options.tuningChangedAt && !isNaN(new Date(options.tuningChangedAt).getTime())) {
        const since = new Date(options.tuningChangedAt).getTime();
        const recent = rows.filter(r => new Date(r.ts).getTime() >= since);
        summary.sinceChange = {
            since: options.tuningChangedAt,
            count: recent.length,
            meanAbsError: recent.length ? round2(mean(recent.map(r => Math.abs(r.error)))) : undefined,
            unchangedMae: recent.length ? round2(mean(recent.map(r => Math.abs(r.previous - r.measured)))) : undefined,
            bias: recent.length ? round2(mean(recent.map(r => r.error))) : undefined,
        };
    }

    // Targets from the local log of applied recommendations (one row per distinct target).
    const targets: TargetTrackingRow[] = [];
    const seen = new Set<string>();
    for (const rec of (options.historyRecords || []).slice().sort((a, b) => new Date(a.appliedAt).getTime() - new Date(b.appliedAt).getTime())) {
        const o = rec && rec.outputs;
        if (!o || o.autoStep || typeof o.lastAppliedTargetFc !== 'number' || !o.lastAppliedTargetDate) continue;
        const key = `${o.lastAppliedTargetDate}|${o.lastAppliedTargetFc}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const when = new Date(o.lastAppliedTargetDate).getTime();
        if (isNaN(when)) continue;
        const row: TargetTrackingRow = { appliedAt: rec.appliedAt, targetFc: o.lastAppliedTargetFc, targetDate: new Date(when).toISOString(), passed: when <= Date.now() };
        if (row.passed) {
            let best: { ts: string; value: number; offsetHours: number } | undefined;
            for (const e of fc) {
                const off = (e.ts.getTime() - when) / 3600000;
                if (Math.abs(off) <= 72 && (!best || Math.abs(off) < Math.abs(best.offsetHours))) best = { ts: e.ts.toISOString(), value: e.value, offsetHours: Math.round(off * 10) / 10 };
            }
            if (best) { row.nearest = best; row.difference = Math.round((best.value - row.targetFc) * 100) / 100; }
        }
        targets.push(row);
    }
    return { rows, summary, targets, skipped, history: { readings: fc.length, from: fc.length ? fc[0].ts.toISOString() : undefined, archived: options.archive ? options.archive.fc.length : 0 } };
}

// One configuration the what-if sweep scored, and how it compared with the current settings.
export interface WhatIfVariant {
    key: string;
    label: string;
    count: number;                       // readings scored (the same readings for every variant)
    meanAbsError?: number;
    rmse?: number;
    bias?: number;                       // mean(projected - measured)
    diff?: number;                       // mean change in absolute error vs the current settings (negative = better)
    diffLow?: number;                    // 90% bootstrap interval of that change
    diffHigh?: number;
    verdict: 'current' | 'better' | 'worse' | 'no clear difference';
    settings?: { [setting: string]: number | boolean };   // the SWG Assist settings that make it differ from the current ones (none for e.g. daylight weighting, which is automatic)
}

export interface WhatIfSweep {
    count: number;                       // readings every variant could score
    skipped: number;
    variants: WhatIfVariant[];           // current settings first, then best to worst
}

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

// Re-scores the projection accuracy under alternative settings -- other averaging windows, daylight
// weighting off, the liquid chlorine credit toggled, other anomaly tolerances -- on the SAME FC
// readings as the current settings, so the comparison is like for like. Each variant's change in
// mean absolute error vs the current settings comes with a 90% bootstrap interval, and a verdict
// ("better"/"worse" only when that interval excludes zero). Yields to the event loop between
// calculations so it can't hold up the rest of njsPC. `onProgress`, if given, is told after each calculation how many of the
// variants x readings are done.
export async function buildWhatIfSweep(params: AutoSwgParams, options: { lookbackDays: number; html?: string; localSwgEntries?: LocalSwgEntry[]; archive?: ArchivedHistory; onProgress?: (phase: string, done: number, total: number) => void }): Promise<WhatIfSweep> {
    const html = options.html || await fetchHtml(params.shareCode);
    const parsedPage = parseWithArchive(html, params.poolName, options.archive);
    const fc = parsedPage.fcEvents;
    const minK = firstScorableReading(fc, parsedPage.swgEvents, options.localSwgEntries || []);
    const from = Date.now() - options.lookbackDays * 86400000;

    const variants: { key: string; label: string; params: AutoSwgParams }[] = [{ key: 'current', label: 'Current settings', params }];
    // A variant identical to the current settings (now that the defaults are a 50% weighting with a 3 to 8 day taper, a
    // couple of the candidates are) would only add a row that says nothing changes, so it is left out.
    const TUNING = ['windowDays', 'creditChlorineAdditions', 'fcAnomalyTolerancePpm', 'projectionWeight', 'projectionTaperStartDays', 'projectionTaperEndDays', 'burnTempAdjust', 'nightBurnRatio', 'sunriseTime', 'sunsetTime'];
    const add = (key: string, label: string, p: AutoSwgParams) => {
        if (TUNING.every(k => (p as any)[k] === (params as any)[k])) return;
        variants.push({ key, label, params: p });
    };
    // Each variant costs one calculation per reading (Tune scores about a hundred readings, at a few hundred ms each on a Raspberry Pi), so the list
    // keeps the alternatives that can matter for a tuned pool, about 15 (it was about 25). Dropped, from the scoring on the author's pool: a 7 day
    // window and weightings of 0 and 25% (clearly worse there), windows of 42 and 56 days (no different from 21 to 28, and slower to follow a
    // season), the 3 to 8, 4 to 10 and 2 to 6 day tapers with and without a 50% weighting (one taper alternative now), the anomaly check off, and
    // the night burn values furthest from the one in use.
    for (const w of [10, 14, 21, 28]) if (w !== params.windowDays) add(`window${w}`, `Averaging window ${w} days`, Object.assign({}, params, { windowDays: w }));
    if (params.sunriseTime && params.sunsetTime) add('noDaylight', 'Daylight weighting off', Object.assign({}, params, { sunriseTime: undefined, sunsetTime: undefined }));
    add('creditToggle', params.creditChlorineAdditions !== false ? 'Liquid chlorine credit off' : 'Liquid chlorine credit on', Object.assign({}, params, { creditChlorineAdditions: params.creditChlorineAdditions === false }));
    const curWeight = typeof params.projectionWeight === 'number' ? params.projectionWeight : 1;
    for (const d of [0.5, 0.65, 0.75, 0.85, 1]) if (Math.abs(d - curWeight) > 1e-9) add(`weight${d}`, `Projection weighting ${Math.round(d * 100)}%`, Object.assign({}, params, { projectionWeight: d }));
    // Gap taper: the weight falls to zero as the last reading gets older. One alternative to what is set: a 5 to 14 day taper, and no taper when one is set.
    add('taper5_14', 'Taper off 5 to 14 days', Object.assign({}, params, { projectionTaperStartDays: 5, projectionTaperEndDays: 14 }));
    if (typeof params.projectionTaperEndDays === 'number' && params.projectionTaperEndDays > 0) add('noTaper', 'No taper', Object.assign({}, params, { projectionTaperEndDays: 0 }));
    // The water temperature adjustment, once there are temperatures logged with the tests to fit it to.
    if (parsedPage.tempEvents.length >= BURN_TEMP_MIN_INTERVALS) add('burnTemp', params.burnTempAdjust === true ? 'Water temperature adjustment off' : 'Water temperature adjustment on', Object.assign({}, params, { burnTempAdjust: params.burnTempAdjust !== true }));
    const curTol = typeof params.fcAnomalyTolerancePpm === 'number' ? params.fcAnomalyTolerancePpm : ANOMALY_TOLERANCE_PPM;
    for (const t of [1, 3]) if (t !== curTol) add(`tol${t}`, `FC anomaly tolerance ${t} ppm`, Object.assign({}, params, { fcAnomalyTolerancePpm: t }));

    // How much less is used at night than by day: the alternatives are scored on the same readings (see describeNightBurn for what Tune says about them).
    // The nearest value below and above the one in use.
    const curNight = typeof params.nightBurnRatio === 'number' && params.nightBurnRatio > 0 ? params.nightBurnRatio : NIGHT_BURN_RATIO_DEFAULT;
    if (params.sunriseTime && params.sunsetTime && !(params.daytimeSharePct > 0)) {
        const ratios = [0.25, 0.5, 0.75, 1];
        const below = ratios.filter(r => r < curNight - 1e-9), above = ratios.filter(r => r > curNight + 1e-9);
        for (const r of [below[below.length - 1], above[0]]) if (typeof r === 'number') add(`night${r}`, `Night burn ${r} of the day rate`, Object.assign({}, params, { nightBurnRatio: r }));
    }

    // Readings worth scoring: a previous reading 0.1 to 14 days earlier, within the lookback.
    const candidates: number[] = [];
    let skipped = 0;
    for (let k = 1; k < fc.length; k++) {
        if (fc[k].ts.getTime() < from) continue;
        const days = (fc[k].ts.getTime() - fc[k - 1].ts.getTime()) / 86400000;
        if (days < 0.1 || days > 14 || k < minK) { skipped++; continue; }
        candidates.push(k);
    }
    // error (projected - measured) per variant per reading
    const errors: Map<number, number>[] = variants.map(() => new Map<number, number>());
    const total = candidates.length * variants.length;
    let done = 0;
    if (options.onProgress) options.onProgress('sweep', 0, total);
    for (const k of candidates) {
        for (let v = 0; v < variants.length; v++) {
            try {
                const r = await computeRecommendation(Object.assign({}, variants[v].params, { inFlight: undefined, asOf: new Date(fc[k].ts.getTime() - 60000) }), html, options.localSwgEntries || [], undefined, options.archive);
                if (r.mostRecentFc && r.mostRecentFc.ts === fc[k - 1].ts.toISOString()) errors[v].set(k, r.projectedCurrentFc - fc[k].value);
            }
            catch (err) { /* too little history before this reading */ }
            done++;
            if (options.onProgress) options.onProgress('sweep', done, total);
            await yieldToEventLoop();
        }
    }
    const common = candidates.filter(k => errors.every(m => m.has(k)));
    skipped += candidates.length - common.length;

    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const round2 = (x: number) => Math.round(x * 100) / 100;
    let seed = 12345; // deterministic bootstrap (mulberry32), so the same data gives the same intervals
    const rand = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const baseAbs = common.map(k => Math.abs(errors[0].get(k)));
    // The settings a variant changes, by their config names, so a result can be applied as is. A taper
    // change always carries both of its days.
    const SETTABLE = ['windowDays', 'creditChlorineAdditions', 'fcAnomalyTolerancePpm', 'projectionWeight', 'projectionTaperStartDays', 'projectionTaperEndDays', 'burnTempAdjust', 'nightBurnRatio'];
    const settingsOf = (p: AutoSwgParams): { [setting: string]: number | boolean } | undefined => {
        const diff: { [setting: string]: number | boolean } = {};
        for (const k of SETTABLE) if ((p as any)[k] !== (params as any)[k] && typeof (p as any)[k] !== 'undefined') diff[k] = (p as any)[k];
        if (typeof diff.projectionTaperEndDays !== 'undefined' && typeof diff.projectionTaperStartDays === 'undefined') diff.projectionTaperStartDays = typeof p.projectionTaperStartDays === 'number' ? p.projectionTaperStartDays : 3;
        return Object.keys(diff).length ? diff : undefined;
    };
    const out: WhatIfVariant[] = variants.map((v, i) => {
        const e = common.map(k => errors[i].get(k));
        const row: WhatIfVariant = { key: v.key, label: v.label, count: e.length, verdict: 'current', settings: i > 0 ? settingsOf(v.params) : undefined };
        if (!e.length) return row;
        row.meanAbsError = round2(mean(e.map(Math.abs)));
        row.rmse = round2(Math.sqrt(mean(e.map(x => x * x))));
        row.bias = round2(mean(e));
        if (i > 0 && e.length >= 5) {
            const d = e.map((x, j) => Math.abs(x) - baseAbs[j]);
            const boots: number[] = [];
            for (let b = 0; b < 2000; b++) { let sum = 0; for (let j = 0; j < d.length; j++) sum += d[Math.floor(rand() * d.length)]; boots.push(sum / d.length); }
            boots.sort((a, b) => a - b);
            row.diff = round2(mean(d)); row.diffLow = round2(boots[100]); row.diffHigh = round2(boots[1899]);
            row.verdict = boots[1899] < 0 ? 'better' : (boots[100] > 0 ? 'worse' : 'no clear difference');
        }
        else if (i > 0) row.verdict = 'no clear difference';
        return row;
    });
    return { count: common.length, skipped, variants: [out[0], ...out.slice(1).sort((a, b) => (typeof a.meanAbsError === 'number' ? a.meanAbsError : Infinity) - (typeof b.meanAbsError === 'number' ? b.meanAbsError : Infinity))] };
}

// The one change a Tune run recommends, if any.
export interface TuneRecommendation {
    kind: 'window' | 'projection' | 'other';
    label: string;
    settings: { [setting: string]: number | boolean };
    currentMae: number;
    expectedMae: number;
    change: number;                      // expected change in mean absolute error (negative = better)
    low: number;                         // 90% range of that change
    high: number;
}

export interface TuneResult {
    status: 'good' | 'recommend' | 'insufficient';
    lookbackDays: number;                // how far back it scored (it widens when the last year holds too few readings)
    widened: boolean;
    readings: number;                    // readings every variant could score
    skipped: number;
    history?: { readings: number; from?: string; archived: number };
    meanAbsError?: number;               // with the current settings
    unchangedMae?: number;               // the no-model baseline "FC unchanged since the last reading"
    skill?: number;
    sinceChange?: { since: string; count: number; meanAbsError?: number; unchangedMae?: number; bias?: number };
    betterCount: number;                 // how many alternatives were clearly better
    nightBurnNote?: string;              // what the history says about how much less chlorine is used at night (and when it cannot tell)
    recommendation?: TuneRecommendation;
}

// What the scored variants say about the night burn (how much less chlorine is used at night than by day). The history only constrains it through the readings
// that span a night, and the difference between neighbouring values is small, so most often it cannot tell: that is said plainly, with the usual figure kept.
function describeNightBurn(variants: WhatIfVariant[], current: number): string | undefined {
    const ratioOf = (v: WhatIfVariant) => (v.settings as any).nightBurnRatio as number;
    const rows = variants.filter(v => v.key.indexOf('night') === 0 && v.settings && typeof (v.settings as any).nightBurnRatio === 'number');
    if (!rows.length) return undefined;
    const better = rows.filter(v => v.verdict === 'better'), worse = rows.filter(v => v.verdict === 'worse'), same = rows.filter(v => v.verdict === 'no clear difference');
    if (better.length) {
        const best = better.slice().sort((a, b) => (a.meanAbsError as number) - (b.meanAbsError as number))[0];
        return `Night burn: the history fits ${ratioOf(best)} of the day rate better than ${current} (a change of ${(best.diff as number).toFixed(2)} ppm in mean error, 90% range ${(best.diffLow as number).toFixed(2)} to ${(best.diffHigh as number).toFixed(2)}).`;
    }
    if (!same.length) return `Night burn: ${current} of the day rate fits the history better than every alternative tried (${worse.map(ratioOf).join(', ')}).`;
    return `Night burn: the history cannot tell ${current} of the day rate from ${same.map(ratioOf).join(', ')}${worse.length ? ` (${worse.map(ratioOf).join(', ')} fit worse)` : ''}: the difference is within the 90% range of no change. Keeping ${current}, the usual figure for a well-kept pool.`;
}

// A guided version of the two reports: fetch the PoolMath page once, score the current settings and the
// alternatives, and boil it down to ONE recommendation. If a different averaging window is clearly better it comes
// first (the window interacts with the weighting and taper, so those are judged after it is applied); otherwise the
// best clearly-better alternative; otherwise the settings are fine. Fewer than 15 readings is too few to tune on.
// `onProgress` is passed on to both reports: the phase ('accuracy', then 'sweep') and how many of its calculations are done.
export async function buildTune(params: AutoSwgParams, options: { lookbackDays: number; html?: string; localSwgEntries?: LocalSwgEntry[]; historyRecords?: any[]; tuningChangedAt?: string; archive?: ArchivedHistory; onProgress?: (phase: string, done: number, total: number) => void }): Promise<TuneResult> {
    const html = options.html || await fetchHtml(params.shareCode);
    const score = async (days: number) => ({
        accuracy: await buildProjectionAccuracy(params, Object.assign({}, options, { html, lookbackDays: days })),
        sweep: await buildWhatIfSweep(params, { lookbackDays: days, html, localSwgEntries: options.localSwgEntries, archive: options.archive, onProgress: options.onProgress }),
    });
    let lookbackDays = options.lookbackDays;
    let { accuracy, sweep } = await score(lookbackDays);
    // A sparse pool can have too few readings in the last year to tune on; look back further (the whole history) then.
    if (sweep.count < 30 && lookbackDays < 3650) {
        const wider = await score(3650);
        if (wider.sweep.count > sweep.count) { accuracy = wider.accuracy; sweep = wider.sweep; lookbackDays = 3650; }
    }
    const cur = sweep.variants[0];
    const result: TuneResult = {
        status: 'good', lookbackDays, widened: lookbackDays > options.lookbackDays, readings: sweep.count, skipped: sweep.skipped, history: accuracy.history,
        meanAbsError: cur ? cur.meanAbsError : undefined,
        unchangedMae: accuracy.summary.unchangedMae, skill: accuracy.summary.skill, sinceChange: accuracy.summary.sinceChange,
        betterCount: 0,
    };
    result.nightBurnNote = describeNightBurn(sweep.variants, typeof params.nightBurnRatio === 'number' && params.nightBurnRatio > 0 ? params.nightBurnRatio : NIGHT_BURN_RATIO_DEFAULT);
    if (sweep.count < 15 || !cur || typeof cur.meanAbsError !== 'number') { result.status = 'insufficient'; return result; }
    const better = sweep.variants.filter(v => v.verdict === 'better' && v.settings && Object.keys(v.settings).length > 0);
    result.betterCount = better.length;
    if (!better.length) return result;
    const keysOf = (v: WhatIfVariant) => Object.keys(v.settings as object);
    const windowRows = better.filter(v => keysOf(v).length === 1 && keysOf(v)[0] === 'windowDays');
    const pool = windowRows.length ? windowRows : better;
    const best = pool.slice().sort((a, b) => (a.meanAbsError as number) - (b.meanAbsError as number))[0];
    const kind: 'window' | 'projection' | 'other' = windowRows.length ? 'window' : (keysOf(best).every(k => k.indexOf('projection') === 0) ? 'projection' : 'other');
    result.status = 'recommend';
    result.recommendation = {
        kind, label: best.label, settings: best.settings as { [setting: string]: number | boolean },
        currentMae: cur.meanAbsError, expectedMae: best.meanAbsError as number,
        change: best.diff as number, low: best.diffLow as number, high: best.diffHigh as number,
    };
    return result;
}

function swgEventsToEntries(events: SwgEvent[]): CombinedHistoryEntry[] {
    return events.map(e => ({ ts: e.ts.toISOString(), type: 'SWG' as const, source: e.source, pct: e.pct, ppmPerDay: e.ppmPerDay, hrs: e.hrs, record: e.record }));
}

// Converts minutes-since-midnight (njsPC's Schedule.startTime/endTime unit) to
// an 'HH:MM' string usable as swgStartTime/swgStopTime, so a recommendation can
// be driven by an actual configured schedule instead of a hand-typed time.
export function minutesToHHMM(minutes: number): string {
    const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
    const hh = Math.floor(m / 60).toString().padStart(2, '0');
    const mm = (m % 60).toString().padStart(2, '0');
    return `${hh}:${mm}`;
}

// Exported for unit testing / offline debugging against a saved copy of the page.
export const __testables = { parseCards, generatedBetween, dailyWindowOverlapHours, parseTimeOfDay, durationHours, fetchHtml, runWindowHoursBetween, deadlineAfterRunHours, nextRunStartAfter,
    tzOffsetMinutes, localMinutesOfDay, localMinuteOfDay, localYmd, zonedTimeToUtc, setDateTimeFormatCache };
