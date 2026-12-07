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

// SWG Assist range control: keep FC between a low and a high value instead of steering to one target. It has no imports so it can be tested alone.
// The rules (a closed-loop backtest of them against the point target is in the project notes):
//   Inside the range the SWG runs the maintenance % (what matches the average burn), trimmed up to `trim` of itself toward the middle of the range:
//     a little less when FC is in the top half, a little more in the bottom half. The trim never lowers the output on a reading older than 1.5 days.
//   Below the range (the projected FC, less an allowance that grows with the age of the reading, is under the low value) the % is raised enough to bring FC
//     to the middle of the range over one run period, never less than the maintenance %.
//   Above the range the SWG is held at 0% (coasting) until the projected FC is half a ppm below the high value. The coasting state is kept between
//     checks by the caller (`coasting`), and it never lasts past a reading 3 days old, or, after a test above the top of the range, past highHoldDays
//     after that test (8 by default), with no old-reading floor while it lasts.
//   A reading older than 2 days adds a bias above the maintenance % (biasPerDay for each day beyond 2, at most 40%), so that a projection that has stopped
//     following the pool cannot leave the SWG below what the burn needs. With `scaledBias` on, that bias is scaled by where the last reading sat: full at or
//     below the middle of the range, none at or above the top, linear between, so a long gap after a high reading does not push FC further above the range.
//   Two corrections to the hold, each with its own switch (a closed-loop backtest of them is in the project notes):
//     Peak cap: the SWG makes all of its chlorine in the run window, faster than the burn takes it away, so FC climbs about half a ppm from the morning low to the
//       afternoon peak. The hold is capped so that the peak, worked out from the projected FC now, stays at or under the top of the range (less a margin).
//     Integral correction: when the last readings average above (or below) the middle of the range, the hold is trimmed down (or up) a little more, by `integral` of
//       the maintenance % at most, so a burn that has changed faster than the averaging window follows is corrected within a few tests instead of a few weeks.
// The projection is open loop between tests, so the range should be wider than the projection's usual error (about 3 ppm).

// The hold at 0% above the range ends when the projection falls this far under the top of the range (the release level), and never lasts past a reading this many
// days old (a projection that far from a test is mostly an average, and the SWG is not held at 0% on it).
export const BAND_RELEASE_PPM = 0.5;
export const BAND_STALE_DAYS = 3;
// After a test above the top of the range, the hold may last longer: until the projection falls to the release level, but at most this many days after that
// test (highHoldDays, a setting; 0 turns it off). A projection from a high test falls toward the range, so trusting it longer keeps FC from being pushed further
// above the range by the old-reading floor (2026-12-07: a return test of 16 ppm against 7 to 10 would have had the SWG at the maintenance % 2.5 days later
// with FC still projected near 13.7).
export const BAND_HIGH_HOLD_DAYS = 8;

export interface BandInput {
    projectedFc: number;        // the projected FC now (ppm)
    avgPerDay: number;          // the average burn (ppm per day)
    elapsedDays: number;        // age of the last FC reading, in days
    low: number;                // the range (ppm)
    high: number;
    trim: number;               // how much of the maintenance % the trim may add or take off, 0 to 1 (default 0.2)
    biasPerDay: number;         // bias above the maintenance % for each day a reading is older than 2 days (default 0.05)
    guardPerDay: number;        // allowance added to the projection's low test for each day of reading age (default 0.3), up to guardCap
    guardCap: number;           // default 2
    maintenancePct: number;     // the % that matches the average burn, 0 to 100
    marginPpm: number;          // how far above the middle of the range to aim when boosting (grows with the age of the reading)
    periodDayEq: number;        // days of consumption in the period one run window ahead (daylight weighted)
    periodRunHours: number;     // hours the SWG is on in that period
    boostPeriods?: number;      // how many run periods that is (for the note), 1 by default
    ppmPerHourAtFull: number;   // ppm the cell adds per run-window hour at 100%
    coasting: boolean;          // the state returned by the last decision that was applied
    peakCap?: boolean;          // keep the afternoon peak at or under the top of the range (off when absent)
    peakMarginPpm?: number;     // how far under the top the peak is kept (default 0.5)
    peakRunHours?: number;      // hours the SWG is on from now to the end of the next (or current) run window
    peakDayEq?: number;         // days of consumption (daylight weighted) over that span
    integral?: number;          // gain of the integral correction, 0 to 1 (0 or absent = off; 0.3 in the settings)
    recentReadings?: number[];  // the last FC readings, oldest first; the last three count
    scaledBias?: boolean;       // scale the old-reading bias by where the last reading sat in the range (off when absent)
    lastReading?: number;       // the last FC reading (ppm), used by scaledBias and highHoldDays
    highHoldDays?: number;      // after a test above the top of the range, hold at 0% until this many days after it (see BAND_HIGH_HOLD_DAYS; 0 or absent = off)
}

export type BandMode = 'coast' | 'boost' | 'hold';
export interface BandDecision {
    pct: number;                // unrounded, 0 to 100
    mode: BandMode;
    coasting: boolean;          // keep this for the next decision
    middle: number;
    note: string;               // one line for the rationale
    peakCapped?: boolean;       // the peak cap lowered the %
    integralTrim?: number;      // the share of the maintenance % the integral correction took off (negative: added)
}

function clamp(x: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, x)); }

export function bandDecision(i: BandInput): BandDecision {
    const lo = i.low, hi = i.high;
    const mid = (lo + hi) / 2, half = (hi - lo) / 2;
    const guard = Math.min(i.guardCap, i.guardPerDay * i.elapsedDays);
    // a test above the range: the hold is trusted up to highHoldDays after it, in place of BAND_STALE_DAYS and the old-reading floor
    const highHold = typeof i.highHoldDays === 'number' && i.highHoldDays > 0 && typeof i.lastReading === 'number' && i.lastReading > hi && i.elapsedDays < i.highHoldDays;
    const stale = i.elapsedDays >= BAND_STALE_DAYS && !highHold;
    let coasting = i.coasting;
    if (i.projectedFc > hi) coasting = true;
    else if (i.projectedFc <= hi - BAND_RELEASE_PPM) coasting = false;
    let pct: number;
    let mode: BandMode;
    let note: string;
    let peakCapped = false;
    let integralTrim = 0;
    if (coasting && !stale) {
        pct = 0; mode = 'coast';
        // coasting stays on from the moment FC went above the top until it falls half a ppm below it, so the projection can already be under the top
        note = i.projectedFc > hi
            ? `FC is projected at ${i.projectedFc.toFixed(2)} ppm, above the top of the range (${hi} ppm), so the SWG is held at 0% until it falls to ${(hi - 0.5).toFixed(1)} ppm.`
            : `FC went above the top of the range (${hi} ppm) and is now projected at ${i.projectedFc.toFixed(2)} ppm, so the SWG stays at 0% until it falls to ${(hi - 0.5).toFixed(1)} ppm.`;
        if (highHold && i.elapsedDays >= 2) note += ` The last test (${i.lastReading!.toFixed(1)} ppm) was above the range, so the hold is trusted up to ${i.highHoldDays} days after it (it is ${i.elapsedDays.toFixed(1)} days old).`;
    }
    else if (i.projectedFc - guard < lo) {
        const need = mid + i.marginPpm - i.projectedFc + i.avgPerDay * i.periodDayEq;
        const raw = (need / (i.ppmPerHourAtFull * Math.max(i.periodRunHours, 0.1))) * 100;
        pct = clamp(raw, i.maintenancePct, 100); mode = 'boost';
        note = `FC is projected at ${i.projectedFc.toFixed(2)} ppm${guard > 0.05 ? ` (${guard.toFixed(1)} ppm of allowance for a ${i.elapsedDays.toFixed(1)} day old reading)` : ''}, below the bottom of the range (${lo} ppm), so the SWG is raised to bring FC to ${mid.toFixed(1)} ppm over ${(i.boostPeriods || 1) === 1 ? 'one run period' : (i.boostPeriods + ' run periods')}.`;
    }
    else {
        let trim = clamp((i.projectedFc - mid) / half, -1, 1) * i.trim;
        if (trim > 0 && i.elapsedDays > 1.5) trim = 0;
        const recent = (i.recentReadings || []).slice(-3);
        let recentMean = mid;
        if (typeof i.integral === 'number' && i.integral > 0 && recent.length >= 2 && i.elapsedDays <= 3) {
            recentMean = recent.reduce((a, b) => a + b, 0) / recent.length;
            integralTrim = clamp((recentMean - mid) / half, -1, 1) * i.integral;
        }
        const uncapped = clamp(i.maintenancePct * (1 - trim - integralTrim), 0, 100);
        pct = uncapped; mode = 'hold';
        let capText = '';
        if (i.peakCap === true && typeof i.peakRunHours === 'number' && i.peakRunHours > 0.05 && typeof i.peakDayEq === 'number' && i.ppmPerHourAtFull > 0) {
            const margin = typeof i.peakMarginPpm === 'number' ? i.peakMarginPpm : 0.5;
            const riseAt = (p: number) => i.ppmPerHourAtFull * i.peakRunHours! * p / 100 - i.avgPerDay * i.peakDayEq!;
            const allowed = (hi - margin - i.projectedFc - riseAt(0)) / (i.ppmPerHourAtFull * i.peakRunHours!) * 100;
            if (allowed < uncapped) {
                pct = clamp(allowed, 0, 100); peakCapped = true;
                capText = ` The run window adds chlorine faster than the burn takes it away, so at ${uncapped.toFixed(1)}% FC would peak near ${(i.projectedFc + riseAt(uncapped)).toFixed(1)} ppm this run; the SWG is held to ${pct.toFixed(1)}% to keep the peak at or under ${(hi - margin).toFixed(2)} ppm.`;
            }
        }
        const trimText = Math.abs(trim) >= 0.005 ? `, ${trim > 0 ? 'trimmed down' : 'trimmed up'} ${Math.abs(trim * 100).toFixed(0)}% toward the middle` : '';
        const integralText = Math.abs(integralTrim) >= 0.005 ? `, and ${integralTrim > 0 ? 'trimmed down' : 'trimmed up'} another ${Math.abs(integralTrim * 100).toFixed(0)}% because the last ${recent.length} readings averaged ${recentMean.toFixed(1)} ppm (the middle of the range is ${mid.toFixed(1)})` : '';
        if (i.projectedFc > hi) note = `FC is projected at ${i.projectedFc.toFixed(2)} ppm, above the top of the range (${hi} ppm), but the last reading is ${i.elapsedDays.toFixed(1)} days old and the projection cannot be trusted that far, so the SWG is not held at 0%: it runs the maintenance % of ${i.maintenancePct.toFixed(1)}%.`;
        else note = `FC is projected at ${i.projectedFc.toFixed(2)} ppm, inside the range (${lo} to ${hi} ppm), so the SWG holds the maintenance % of ${i.maintenancePct.toFixed(1)}%${trimText}${integralText}.${capText}`;
    }
    if (i.elapsedDays > 2 && !(mode === 'coast' && highHold)) {
        let scale = 1;
        if (i.scaledBias === true && typeof i.lastReading === 'number' && hi > mid) scale = clamp((hi - i.lastReading) / (hi - mid), 0, 1);
        const floor = i.maintenancePct * (1 + Math.min(0.4, i.biasPerDay * scale * (i.elapsedDays - 2)));
        if (pct < floor) {
            pct = floor;
            const scaleText = scale < 1 ? `, scaled down to ${Math.round(scale * 100)}% of the full bias because the last reading was ${i.lastReading!.toFixed(1)} ppm` : '';
            note += ` The last reading is ${i.elapsedDays.toFixed(1)} days old, so the SWG runs at no less than ${floor.toFixed(1)}% (the maintenance % plus a bias for the age of the reading${scaleText}).`;
        }
        else if (scale < 1 && pct < i.maintenancePct * (1 + Math.min(0.4, i.biasPerDay * (i.elapsedDays - 2)))) {
            note += ` The last reading is ${i.elapsedDays.toFixed(1)} days old, but it was ${i.lastReading!.toFixed(1)} ppm, so the raise for an old reading is scaled down to ${Math.round(scale * 100)}% of the full bias and does not lift the SWG here.`;
        }
    }
    return { pct: clamp(pct, 0, 100), mode: mode, coasting: coasting, middle: mid, note: note, peakCapped: peakCapped, integralTrim: integralTrim };
}
