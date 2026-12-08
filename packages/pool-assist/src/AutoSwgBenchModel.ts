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

// SWG Assist Model Bench, the models (AutoSwgBench.ts runs them). Pure functions only: no files, no clock, no globals, so they can be unit tested.
//
// The bench lets several FC projection models ("variants") project the FC of each new test from the reading before it, the same way, and scores the
// misses. It never changes the SWG %. Every variant shares one hourly form, summed over the gap between two readings:
//     loss(h) = a x FC(h)/CYA(h) x S(h) / 1000 + b / 24
// S is a sunlight term in W/m2 for the hour: the station's sun, the pool's sun (the station's sun times the sunlit share of the water, after the
// house's eave shadow and the enclosure screen, see poolSunFraction), or the clear-sky pool sun times the recent clearness (what a forecast can know).
// a and b are refitted at each check on the FC intervals of the last fitDays days (ridge least squares). The chlorine made in the gap (the cell, from
// its hourly output log through the 3-hour cycle count, plus any liquid chlorine) is the same for every variant, so only the loss is compared.
// A plain variant is the app's flat average: the consumption since the newest reading at least windowDays old, per day, times the gap.
// With steadyFc the steady part is per ppm of FC (b x FC(h) / 24, b in 1/day) instead of flat, for a plain variant and a model alike: the burn
// rises and falls with FC (2026-12-08: the 11-20 to 12-05 trip ran FC from 9 to 16, and every flat burn projected 22-24 against a test of 16).
//
// A miss is the test minus the projection; it equals the projected loss minus the actual loss.

import type { ChlorinatorOutputHour } from '../../../controller/ChlorinatorLog';
import type { CycleContext } from '../../../controller/ChlorinatorUsage';
import { host } from './host';

export const HOUR_MS = 3600000;
export const DAY_MS = 24 * HOUR_MS;
const DEG = Math.PI / 180;
const MG_PER_LB = 453592.37;
const L_PER_GAL = 3.785411784;

// ---------------------------------------------------------------- sun position

// The sun's declination (rad) and the equation of time (minutes) at a moment (NOAA's fractional-year series, as WeatherHistory.ts uses).
function sunAngles(t: number): { decl: number; eot: number } {
    const d = new Date(t);
    const start = Date.UTC(d.getUTCFullYear(), 0, 1);
    const doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - start) / DAY_MS) + 1;
    const g = 2 * Math.PI / 365 * (doy - 1 + (d.getUTCHours() - 12) / 24);
    const eot = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    return { decl: decl, eot: eot };
}

// The sun's altitude above the horizon and its azimuth (clockwise from true north), both in radians, at a moment and place.
export function sunPosition(t: number, lat: number, lon: number): { alt: number; az: number } {
    const { decl, eot } = sunAngles(t);
    const d = new Date(t);
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
    const ha = ((minutes + eot + 4 * lon) / 4 - 180) * DEG;
    const phi = lat * DEG;
    const cz = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
    const alt = Math.asin(Math.max(-1, Math.min(1, cz)));
    // measured from south (positive to the west), then turned to be measured from north
    const azS = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi));
    let az = azS + Math.PI;
    if (az >= 2 * Math.PI) az -= 2 * Math.PI;
    return { alt: alt, az: az };
}

// Clear-sky global horizontal radiation (W/m2) at a moment, Haurwitz's formula (as WeatherHistory.clearSkyRadiation).
export function clearSkyRadiation(t: number, lat: number, lon: number): number {
    const s = Math.sin(sunPosition(t, lat, lon).alt);
    return s > 0 ? 1098 * s * Math.exp(-0.057 / s) : 0;
}

// ---------------------------------------------------------------- pool geometry

// The pool, the house edge that shades it and the screen enclosure over it. Distances in feet unless the name says inches.
//   wallFacingDeg   the direction the house's back wall faces (true bearing); the eave's shadow falls from the opposite direction
//   edgeHeightIn    the shading edge (the enclosure's splash panel under the back of the gutter) above the deck
//   deckToWaterIn   the drop from the deck to the water, added to the edge height
//   nearestIn       the pool's nearest point from the line straight below the shading edge (measured)
//   outline         the pool's outline, x along the wall (increasing toward wallFacing + 90), y away from the wall line; it is moved so its nearest
//                   point is nearestIn from the edge line
//   enclosure       the screen cage over the pool: x0 and width along the wall, depth from the edge line; a hip roof with its ridge along the wall
//   pitchDeg        the roof planes' pitch
//   meshOpen        the share of the sun the mesh lets through when the sun meets it straight on
//   frameShade      the share of the beam the cage frame's members shade
//   gridFt          the spacing of the points the sunlit share is counted on
export interface BenchGeometry {
    wallFacingDeg: number; edgeHeightIn: number; deckToWaterIn: number; nearestIn: number;
    outline: [number, number][];
    enclosure: { x0: number; width: number; depth: number };
    pitchDeg: number; meshOpen: number; frameShade: number; gridFt: number;
}

// The survey's kidney outline (feet), the user's measured 32 in, the 118.5 in splash panel, a 48 x 21 ft cage with an 18 x 14 mesh hip roof.
export const DEFAULT_GEOMETRY: BenchGeometry = {
    wallFacingDeg: 9.13, edgeHeightIn: 118.5, deckToWaterIn: 5, nearestIn: 32,
    outline: [[22.5, 19.9], [28.4, 20.5], [34.2, 19.9], [37.8, 20.4], [40.7, 19.9], [42.9, 18.1], [44.1, 15.4], [44.4, 12.4], [43.6, 9.1], [41.7, 6.1], [38.8, 4.5], [36.4, 4.5],
        [33.5, 5.2], [31.0, 4.9], [28.4, 5.7], [25.5, 7.0], [22.5, 7.9], [19.3, 8.2], [17.0, 9.4], [15.3, 11.7], [14.8, 14.4], [15.7, 17.2], [17.9, 19.2], [20.4, 19.9]],
    enclosure: { x0: 5.6, width: 48, depth: 21 },
    pitchDeg: 18, meshOpen: 0.68, frameShade: 0.06, gridFt: 1
};

// Fills in what a stored geometry lacks from the default.
export function normalizeGeometry(raw: any): BenchGeometry {
    const g: any = Object.assign({}, DEFAULT_GEOMETRY);
    if (raw && typeof raw === 'object') {
        for (const k of ['wallFacingDeg', 'edgeHeightIn', 'deckToWaterIn', 'nearestIn', 'pitchDeg', 'meshOpen', 'frameShade', 'gridFt']) {
            const v = Number(raw[k]);
            if (raw[k] !== null && typeof raw[k] !== 'undefined' && isFinite(v)) g[k] = v;
        }
        if (Array.isArray(raw.outline) && raw.outline.length >= 3 && raw.outline.every((p: any) => Array.isArray(p) && isFinite(Number(p[0])) && isFinite(Number(p[1]))))
            g.outline = raw.outline.map((p: any) => [Number(p[0]), Number(p[1])]);
        if (raw.enclosure && typeof raw.enclosure === 'object') {
            const e = raw.enclosure;
            g.enclosure = {
                x0: isFinite(Number(e.x0)) ? Number(e.x0) : DEFAULT_GEOMETRY.enclosure.x0,
                width: Number(e.width) > 0 ? Number(e.width) : DEFAULT_GEOMETRY.enclosure.width,
                depth: Number(e.depth) > 0 ? Number(e.depth) : DEFAULT_GEOMETRY.enclosure.depth
            };
        }
    }
    g.gridFt = Math.max(0.25, Math.min(5, g.gridFt));
    g.meshOpen = Math.max(0, Math.min(1, g.meshOpen));
    g.frameShade = Math.max(0, Math.min(0.9, g.frameShade));
    return g as BenchGeometry;
}

interface GridPoint { y: number; plane: number; }
interface Plane { tilt: number; facing: number; }
const gridCache = new Map<string, { points: GridPoint[]; planes: Plane[] }>();

function insidePolygon(x: number, y: number, p: [number, number][]): boolean {
    let c = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const [x1, y1] = p[i], [x2, y2] = p[j];
        if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) c = !c;
    }
    return c;
}

// The points the sunlit share is counted on, each with its distance from the edge line and the roof plane above it (the nearest eave of the hip
// roof: 0 the plane rising from the house, 1 the far plane, 2 the end at small x, 3 the end at large x).
function poolGrid(g: BenchGeometry): { points: GridPoint[]; planes: Plane[] } {
    const key = JSON.stringify(g);
    const hit = gridCache.get(key);
    if (hit) return hit;
    const xs = g.outline.map(p => p[0]), ys = g.outline.map(p => p[1]);
    const shift = Math.min(...ys) - g.nearestIn / 12;
    const points: GridPoint[] = [];
    const e = g.enclosure;
    for (let x = Math.min(...xs) + g.gridFt / 2; x < Math.max(...xs); x += g.gridFt) {
        for (let y = Math.min(...ys) + g.gridFt / 2; y < Math.max(...ys); y += g.gridFt) {
            if (!insidePolygon(x, y, g.outline)) continue;
            const yy = y - shift;
            const d = [yy, e.depth - yy, x - e.x0, e.x0 + e.width - x];
            let plane = 0;
            for (let k = 1; k < 4; k++) if (d[k] < d[plane]) plane = k;
            points.push({ y: yy, plane: plane });
        }
    }
    const w = g.wallFacingDeg * DEG, tilt = g.pitchDeg * DEG;
    // the plane rising from the house faces away from the pool, toward the house; the far plane faces the way the wall does; the ends face along the wall
    const planes: Plane[] = [{ tilt: tilt, facing: w + Math.PI }, { tilt: tilt, facing: w }, { tilt: tilt, facing: w - Math.PI / 2 }, { tilt: tilt, facing: w + Math.PI / 2 }];
    const out = { points: points, planes: planes };
    if (gridCache.size > 8) gridCache.clear();
    gridCache.set(key, out);
    return out;
}

// What an 18 x 14 mesh lets through by the sun's elevation above the mesh plane (degrees), at 0.68 open straight on: the wire's thickness
// closes it up as the sun gets lower (from the 2026-11-07 screen analysis). Scaled for another open share.
const MESH_TABLE: [number, number][] = [[0, 0], [20, 0.40], [37, 0.58], [62, 0.66], [85, 0.68], [90, 0.68]];
export function meshTransmission(elevationDeg: number, open: number = 0.68): number {
    const a = Math.max(0, Math.min(90, elevationDeg));
    for (let i = 1; i < MESH_TABLE.length; i++) {
        const [a1, v1] = MESH_TABLE[i - 1], [a2, v2] = MESH_TABLE[i];
        if (a <= a2) return (v1 + (v2 - v1) * (a - a1) / (a2 - a1)) * open / 0.68;
    }
    return open;
}

// The share of the sun that reaches the water at a moment: `lit` the share of the pool outside the eave's shadow, `screen` the mean mesh
// transmission over the lit points (each under its own roof plane) with the frame's shade, `total` the two together (0 at night).
// The eave's shadow reaches h / tan(altitude) x cos(sun azimuth - (wall facing + 180)) out from the edge line; a point closer than that is shaded.
export function poolSunFraction(t: number, lat: number, lon: number, g: BenchGeometry = DEFAULT_GEOMETRY): { lit: number; screen: number; total: number; alt: number; az: number } {
    const { alt, az } = sunPosition(t, lat, lon);
    if (alt <= 0.01) return { lit: 0, screen: 0, total: 0, alt: alt, az: az };
    const { points, planes } = poolGrid(g);
    if (!points.length) return { lit: 0, screen: 0, total: 0, alt: alt, az: az };
    const h = (g.edgeHeightIn + g.deckToWaterIn) / 12;
    const toward = Math.cos(az - (g.wallFacingDeg * DEG + Math.PI));
    const reach = toward > 0 ? h / Math.tan(alt) * toward : -Infinity;
    const trans = planes.map(p => {
        const cosI = Math.sin(alt) * Math.cos(p.tilt) + Math.cos(alt) * Math.sin(p.tilt) * Math.cos(az - p.facing);
        return meshTransmission(90 - Math.acos(Math.min(1, Math.abs(cosI))) / DEG, g.meshOpen) * (1 - g.frameShade);
    });
    let lit = 0, sum = 0;
    for (const p of points) {
        if (p.y < reach) continue;
        lit++; sum += trans[p.plane];
    }
    return { lit: lit / points.length, screen: lit ? sum / lit : 0, total: sum / points.length, alt: alt, az: az };
}

// The mean of a function over an hour that ends at tEnd, from six samples at its 5-minute marks (5, 15, ... 55 minutes into the hour).
function hourMean(tEnd: number, f: (t: number) => number): number {
    let s = 0;
    for (let k = 0; k < 6; k++) s += f(tEnd - HOUR_MS + (5 + 10 * k) * 60000);
    return s / 6;
}

// ---------------------------------------------------------------- the sun by hour, kept
//
// An hour's sun on the pool and its clear-sky radiation depend only on the hour, the place and the outline, so each is worked out once and kept
// (it is most of the time the hourly inputs take: about 0.15 s per 4000 hours on a PC, several times that on a Pi). warmSun works the hours out
// in slices, giving the event loop back between them, so a job can fill the cache before it builds its rows.
const SUN_KEEP_MAX = 40000;    // hours (more than four years)
const sunCache = new Map<string, { frac: number; clear: number }>();
let sunGeomKey = '';
function sunKey(t: number, lat: number, lon: number): string { return `${t}|${lat}|${lon}`; }
function useGeometry(g: BenchGeometry) {
    const k = JSON.stringify(g || null);
    if (k !== sunGeomKey) { sunCache.clear(); sunGeomKey = k; }
}
export function sunOfHour(t: number, lat: number, lon: number, geometry: BenchGeometry = DEFAULT_GEOMETRY): { frac: number; clear: number } {
    useGeometry(geometry);
    const k = sunKey(t, lat, lon);
    let v = sunCache.get(k);
    if (!v) {
        v = { frac: hourMean(t, x => poolSunFraction(x, lat, lon, geometry).total), clear: hourMean(t, x => clearSkyRadiation(x, lat, lon)) };
        if (sunCache.size >= SUN_KEEP_MAX) sunCache.clear();
        sunCache.set(k, v);
    }
    return v;
}
// Fills the cache for the hours ending in (from, to], `yieldFn` between slices of about `sliceMs`.
export async function warmSun(from: number, to: number, lat: number | undefined, lon: number | undefined, geometry: BenchGeometry, yieldFn: () => Promise<void>, sliceMs: number = 15): Promise<void> {
    if (typeof lat !== 'number' || typeof lon !== 'number' || !isFinite(lat) || !isFinite(lon)) return;
    const first = Math.floor(from / HOUR_MS) * HOUR_MS + HOUR_MS, last = Math.floor(to / HOUR_MS) * HOUR_MS;
    let t0 = Date.now();
    for (let t = first; t <= last; t += HOUR_MS) {
        sunOfHour(t, lat, lon, geometry);
        if (Date.now() - t0 >= sliceMs) { await yieldFn(); t0 = Date.now(); }
    }
}

// ---------------------------------------------------------------- hourly inputs

export interface BenchWeatherHour { t: number; lt?: string; solarRad?: number; solarRadMean?: number; clearness?: number; clearnessMean?: number; precipTotal?: number; temp?: number; humidity?: number; windSpeed?: number; }
export interface BenchTempHour { t: number; v: number; }           // the start of the hour, the mean water temperature while the pump ran
export interface BenchPumpHour { t: number; seconds: number; }     // the start of the hour, the seconds the pump ran
export interface BenchSwgEntry { ts: number; ppmPerDay: number; hrs: number; pct: number; }

// What buildHourlyInputs reads. Every list is oldest first; any can be empty (the rows then say the input is missing).
export interface BenchSources {
    lat?: number; lon?: number;
    gallons: number;
    cellLbsPerDay: number;
    outputHours: ChlorinatorOutputHour[];      // the chlorinator's hourly output log
    cycle?: CycleContext;                     // the cycle count's context, when the cell is counted by its cycles
    swgEntries: BenchSwgEntry[];               // before the output log: the SWG history (credited ppm a day over `hrs` hours around midday)
    chlorine: { ts: number; ppm: number }[];   // liquid chlorine added
    weather: BenchWeatherHour[];
    waterTemp: BenchTempHour[];
    pump: BenchPumpHour[];
    salt: { t: number; ppm: number }[];
    ph?: { t: number; v: number }[];           // PoolMath's pH tests
    // njsPC's solar array and air sensors, hourly (t the start of the hour); solarRunSec the seconds solar ran in the hour, where known
    solarTemp?: { t: number; solar?: number; solarHi?: number; air?: number; solarRunSec?: number }[];
}

// One hour of inputs. `t` is the END of the hour (as the weather log keys its hours). Sunlight is W/m2, the hour's mean.
export interface BenchHour {
    t: number;
    gen: number;            // ppm of FC made in the hour (cell and liquid chlorine)
    genFrom: 'log' | 'swg' | 'none';
    sun?: number;           // the station's sun: the mean of its five-minute readings where there are any, else the hour's high
    sunHigh?: number;       // the hour's high
    frac: number;           // the share of the sun that reaches the water (see poolSunFraction)
    clear: number;          // clear-sky sun at the station
    clearness?: number;
    rain?: number;          // inches
    temp?: number;          // water temperature
    pumpSec?: number;
    salt?: number;
    air?: number;           // the station's air temperature (F), humidity (%) and wind (mph), for the evaporation (AutoSwgBenchWater.ts)
    rh?: number;
    wind?: number;
    dil?: number;           // the hour's concentration factor from the water balance (rain and added water below 1, evaporation above 1)
    ph?: number;            // the newest PoolMath pH test at or before the hour (held: nothing between tests is modelled, so no look-ahead)
    solarT?: number;        // the solar temperature sensor (a black sensor beside the collectors), the hour's mean and high, and the pool's own air sensor (shaded), F
    solarTHi?: number;
    airLocal?: number;
    airFill?: number;       // no pool air reading: the station's air moved by the median difference of the hours with both (fillSensorGaps)
    solarFill?: number;     // a daylight hour with no solar sensor reading: the solar excess (F) estimated from the station's sun (fillSensorGaps)
    solarRunSec?: number;   // the seconds solar ran in the hour, where known (for the coverage report; the array and air sensors are right either way)
}

// Liquid chlorine: ppm that `ml` of a `percent` solution adds to `gallons`.
export function chlorinePpm(percent: number, ml: number, gallons: number): number {
    return gallons > 0 ? (percent / 100) * 1e6 * ml / (gallons * 3785.411784) : 0;
}

// ppm of FC that `pounds` of chlorine make in `gallons`.
export function poundsToPpm(pounds: number, gallons: number): number { return gallons > 0 ? pounds * MG_PER_LB / (gallons * L_PER_GAL) : 0; }

// The hours that end after `from` and at or before `to`, oldest first. The geometry decides the share of the sun on the water, the place the sun.
export function buildHourlyInputs(src: BenchSources, from: number, to: number, geometry: BenchGeometry = DEFAULT_GEOMETRY): BenchHour[] {
    const g = buildHourlyInputsSteps(src, from, to, geometry);
    let r = g.next();
    while (!r.done) r = g.next();
    return r.value;
}
// The same in steps: it yields between its passes and every few hundred hours inside the long ones, so a queued job can give the event loop back
// (2026-12-07: the year of long rows, built in one go, held njsPC about 1.4 s on the Pi at the first water report after a start).
export function* buildHourlyInputsSteps(src: BenchSources, from: number, to: number, geometry: BenchGeometry = DEFAULT_GEOMETRY): Generator<void, BenchHour[], void> {
    const first = Math.floor(from / HOUR_MS) * HOUR_MS + HOUR_MS, last = Math.floor(to / HOUR_MS) * HOUR_MS;
    const rows: BenchHour[] = [];
    const index = new Map<number, BenchHour>();
    const hasPlace = typeof src.lat === 'number' && typeof src.lon === 'number' && isFinite(src.lat) && isFinite(src.lon);
    for (let t = first; t <= last; t += HOUR_MS) {
        const r: BenchHour = { t: t, gen: 0, genFrom: 'none', frac: 0, clear: 0 };
        if (hasPlace) {
            const sun = sunOfHour(t, src.lat, src.lon, geometry);
            r.frac = sun.frac;
            r.clear = sun.clear;
        }
        rows.push(r); index.set(t, r);
        if ((rows.length & 511) === 0) yield;
    }
    yield;
    // the cell: each logged hour (keyed by its start) through the base's count, which counts an hour once from all its lines (an njsPC
    // restart splits an hour into two or three); the hours before the log from the SWG entries
    let logStart = Infinity;
    const linesByHour = new Map<number, ChlorinatorOutputHour[]>();
    for (const h of src.outputHours || []) {
        const start = new Date(h.t).getTime();
        if (!isFinite(start)) continue;
        logStart = Math.min(logStart, start);
        if (!index.has(start + HOUR_MS)) continue;
        const list = linesByHour.get(start);
        if (list) list.push(h); else linesByHour.set(start, [h]);
    }
    let n = 0;
    for (const [start, lines] of Array.from(linesByHour.entries())) {
        const r = index.get(start + HOUR_MS);
        const u = host().shared.cellUsageSince(lines, start, src.cellLbsPerDay, src.cycle, to);
        r.gen += poundsToPpm(u.pounds, src.gallons);
        r.genFrom = 'log';
        if ((++n & 127) === 0) yield;
    }
    yield;
    const entries = (src.swgEntries || []).filter(e => e && isFinite(e.ts)).sort((a, b) => a.ts - b.ts);
    if (entries.length) {
        let k = 0;
        for (const r of rows) {
            if (r.t - HOUR_MS >= logStart) continue;
            // the entry in force at the middle of the hour, its ppm a day spread over its run hours, centred on 12:10 local time
            const mid = r.t - HOUR_MS / 2;
            while (k + 1 < entries.length && entries[k + 1].ts <= mid) k++;
            const e = entries[k];
            if (e.ts > mid || !(e.hrs > 0)) continue;
            const d = new Date(r.t - HOUR_MS);
            const startMin = d.getHours() * 60 + d.getMinutes();
            const lo = 12 * 60 + 10 - e.hrs * 30, hi = 12 * 60 + 10 + e.hrs * 30;
            const overlap = Math.max(0, Math.min(startMin + 60, hi) - Math.max(startMin, lo)) / 60;
            r.gen += e.ppmPerDay / e.hrs * overlap;
            r.genFrom = 'swg';
        }
    }
    for (const c of src.chlorine || []) {
        const r = index.get(Math.ceil(c.ts / HOUR_MS) * HOUR_MS);
        if (r) r.gen += c.ppm;
    }
    yield;
    // weather: the hour's sun and clearness, and the rain from the day's running total (it starts again at the station's local midnight)
    let prevDay: string | undefined, prevTotal = 0;
    for (const w of (src.weather || []).slice().sort((a, b) => a.t - b.t)) {
        const r = index.get(Math.round(w.t / HOUR_MS) * HOUR_MS);
        const day = typeof w.lt === 'string' ? w.lt.slice(0, 10) : new Date(w.t - 1).toDateString();
        if (typeof w.precipTotal === 'number') {
            const rain = day === prevDay ? Math.max(0, w.precipTotal - prevTotal) : w.precipTotal;
            prevDay = day; prevTotal = w.precipTotal;
            if (r) r.rain = rain;
        }
        if (!r) continue;
        if (typeof w.temp === 'number') r.air = w.temp;
        if (typeof w.humidity === 'number') r.rh = w.humidity;
        if (typeof w.windSpeed === 'number') r.wind = w.windSpeed;
        if (typeof w.solarRad === 'number') r.sunHigh = w.solarRad;
        const mean = typeof w.solarRadMean === 'number' ? w.solarRadMean : w.solarRad;
        if (typeof mean === 'number') r.sun = mean;
        const cl = typeof w.clearnessMean === 'number' ? w.clearnessMean : w.clearness;
        if (typeof cl === 'number') r.clearness = cl;
    }
    yield;
    for (const x of src.waterTemp || []) { const r = index.get(Math.floor(x.t / HOUR_MS) * HOUR_MS + HOUR_MS); if (r && typeof x.v === 'number') r.temp = x.v; }
    for (const x of src.pump || []) { const r = index.get(Math.floor(x.t / HOUR_MS) * HOUR_MS + HOUR_MS); if (r) r.pumpSec = (r.pumpSec || 0) + x.seconds; }
    for (const x of src.solarTemp || []) {
        const r = index.get(Math.floor(x.t / HOUR_MS) * HOUR_MS + HOUR_MS);
        if (r) mergeSolarSensor(r, x);
    }
    yield;
    // the pH: the newest test at or before the middle of the hour
    const phs = (src.ph || []).filter(p => p && isFinite(p.t) && typeof p.v === 'number' && isFinite(p.v)).sort((a, b) => a.t - b.t);
    if (phs.length) {
        let k = -1;
        for (const r of rows) { const mid = r.t - HOUR_MS / 2; while (k + 1 < phs.length && phs[k + 1].t <= mid) k++; if (k >= 0) r.ph = phs[k].v; }
    }
    let si = 0;
    const salt = (src.salt || []).slice().sort((a, b) => a.t - b.t);
    for (const r of rows) {
        while (si + 1 < salt.length && salt[si + 1].t <= r.t) si++;
        if (salt.length && salt[si].t <= r.t) r.salt = salt[si].ppm;
    }
    fillSensorGaps(rows);
    return rows;
}

// The array sensor is a black sensor beside the collectors, standing in for the array's temperature as if no water flowed through it, and the air
// sensor is in the shade: both are right in every state (user, 2026-12-08), so they are taken as they are, solar running or not. The seconds solar
// ran are kept for the coverage report.
export function mergeSolarSensor(r: BenchHour, x: { solar?: number; solarHi?: number; air?: number; solarRunSec?: number }): void {
    if (typeof x.solarRunSec === 'number') r.solarRunSec = x.solarRunSec;
    if (typeof x.solar === 'number') r.solarT = x.solar;
    if (typeof x.solarHi === 'number') r.solarTHi = x.solarHi;
    if (typeof x.air === 'number') r.airLocal = x.air;
}

// 2026-12-08: njsPC kept the pool's air sensor only from 12-06, and the solar sensor before that only from the solar logs, which name it only while
// solar is judged (so not at all from mid-November, with solar off for winter). An hour with no pool air takes the station's air moved by the median
// of (pool air - station air) over the hours that have both (24 at least, else no move). A daylight hour with no solar sensor takes an estimate of the
// solar excess from the station's sun, by the least-squares ratio of the two over the daylight hours that have both (48 at least, else
// SOLAR_F_PER_WM2). Filled hours are estimates, never readings: sunFeature uses an interval only when SOLAR_MIN_REAL of its sun is real, and
// fitVariant weights an interval by that share.
export const SOLAR_MIN_REAL = 0.85;
export function fillSensorGaps(rows: BenchHour[]): void {
    const diffs: number[] = [];
    for (const r of rows) if (typeof r.airLocal === 'number' && typeof r.air === 'number') diffs.push(r.airLocal - r.air);
    diffs.sort((a, b) => a - b);
    const offset = diffs.length >= 24 ? diffs[Math.floor(diffs.length / 2)] : 0;
    for (const r of rows) {
        if (typeof r.airLocal !== 'number' && typeof r.air === 'number') r.airFill = Math.round((r.air + offset) * 100) / 100;
        else delete r.airFill;
    }
    let sxy = 0, sxx = 0, n = 0;
    for (const r of rows) {
        if (!(r.clear > 20) || typeof r.sun !== 'number') continue;
        const e = solarExcess(r);
        if (typeof e !== 'number') continue;
        sxy += e * r.sun; sxx += r.sun * r.sun; n++;
    }
    const k = n >= 48 && sxx > 0 ? sxy / sxx : SOLAR_F_PER_WM2;
    for (const r of rows) {
        if (r.clear > 20 && typeof r.solarT !== 'number' && typeof r.sun === 'number') r.solarFill = Math.round(Math.max(0, r.sun * k) * 1000) / 1000;
        else delete r.solarFill;
    }
}

// How much of a span the hourly inputs cover: the share of hours with sun, generation from the log, water temperature and pump time, and of the
// pool's own sensors the share read and the share filled (fillSensorGaps).
export function inputCoverage(rows: BenchHour[], from: number, to: number): { hours: number; sun: number; genLog: number; genAny: number; temp: number; pump: number; solarReal: number; solarFill: number; airReal: number; airFill: number } {
    const sel = rows.filter(r => r.t > from && r.t <= to);
    const n = sel.length || 1;
    return {
        hours: sel.length,
        sun: sel.filter(r => typeof r.sun === 'number').length / n,
        genLog: sel.filter(r => r.genFrom === 'log').length / n,
        genAny: sel.filter(r => r.genFrom !== 'none').length / n,
        temp: sel.filter(r => typeof r.temp === 'number').length / n,
        pump: sel.filter(r => typeof r.pumpSec === 'number').length / n,
        solarReal: sel.filter(r => typeof r.solarT === 'number').length / n,
        solarFill: sel.filter(r => typeof r.solarFill === 'number').length / n,
        airReal: sel.filter(r => typeof r.airLocal === 'number').length / n,
        airFill: sel.filter(r => typeof r.airFill === 'number').length / n
    };
}
// The same per day (local date of the hour's start), as counts of hours: what each input had, read or filled, and what it lacked. solarRan: the
// hours solar ran at all; solarState: the hours where whether solar ran is known.
export interface DayCoverage {
    date: string; hours: number; sun: number; genLog: number; genAny: number; temp: number; pump: number;
    solarReal: number; solarFill: number; solarMissing: number; solarRan: number; solarState: number; airReal: number; airFill: number; airMissing: number;
}
export function dailyCoverage(rows: BenchHour[], from: number, to: number, dateOf: (t: number) => string = t => new Date(t).toLocaleDateString('en-CA')): DayCoverage[] {
    const days = new Map<string, DayCoverage>();
    for (const r of rows) {
        if (!(r.t > from && r.t <= to)) continue;
        const date = dateOf(r.t - HOUR_MS);
        let d = days.get(date);
        if (!d) days.set(date, d = { date: date, hours: 0, sun: 0, genLog: 0, genAny: 0, temp: 0, pump: 0, solarReal: 0, solarFill: 0, solarMissing: 0, solarRan: 0, solarState: 0, airReal: 0, airFill: 0, airMissing: 0 });
        d.hours++;
        if (typeof r.sun === 'number') d.sun++;
        if (r.genFrom === 'log') d.genLog++;
        if (r.genFrom !== 'none') d.genAny++;
        if (typeof r.temp === 'number') d.temp++;
        if (typeof r.pumpSec === 'number') d.pump++;
        if (typeof r.solarT === 'number') d.solarReal++; else if (typeof r.solarFill === 'number') d.solarFill++; else d.solarMissing++;
        if (typeof r.solarRunSec === 'number') { d.solarState++; if (r.solarRunSec > 0) d.solarRan++; }
        if (typeof r.airLocal === 'number') d.airReal++; else if (typeof r.airFill === 'number') d.airFill++; else d.airMissing++;
    }
    return Array.from(days.values()).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

// ---------------------------------------------------------------- readings and intervals

export interface FcReading { t: number; fc: number; }
// Two consecutive FC readings and the chlorine made and added between them (ppm).
export interface Interval { t1: number; f1: number; t2: number; f2: number; gen: number; }
export function consumption(iv: Interval): number { return iv.gen - (iv.f2 - iv.f1); }
export function gapDays(iv: { t1: number; t2: number }): number { return (iv.t2 - iv.t1) / DAY_MS; }
// The FC-days of an interval (ppm x days): FC straight between its two readings, over the gap. The steady term's column with steadyFc.
export function fcDays(iv: { t1: number; t2: number; f1: number; f2: number }): number { return gapDays(iv) * Math.max(0, (iv.f1 + iv.f2) / 2); }

// The index of the first row that ends after t (rows are oldest first).
export function firstRowAfter(rows: { t: number }[], t: number): number {
    let lo = 0, hi = rows.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m].t <= t) lo = m + 1; else hi = m; }
    return lo;
}

// The chlorine the rows say was made between two moments; the hours at either end count for the part of them inside.
export function generationBetween(rows: BenchHour[], t1: number, t2: number): number {
    let g = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t - HOUR_MS < t2; i++) {
        const r = rows[i];
        const part = (Math.min(r.t, t2) - Math.max(r.t - HOUR_MS, t1)) / HOUR_MS;
        if (part > 0) g += r.gen * part;
    }
    return g;
}

// Consecutive readings as intervals, with the chlorine from the rows (or from `gen`, when it is given for each pair).
export function intervalsFrom(readings: FcReading[], rows: BenchHour[]): Interval[] {
    const out: Interval[] = [];
    for (let k = 0; k + 1 < readings.length; k++) {
        const a = readings[k], b = readings[k + 1];
        if (!(b.t > a.t)) continue;
        out.push({ t1: a.t, f1: a.fc, t2: b.t, f2: b.fc, gen: generationBetween(rows, a.t, b.t) });
    }
    return out;
}

// ---------------------------------------------------------------- CYA

export interface CyaTest { t: number; ppm: number; }
// The CYA of an hour as known at `asOf`, held at the last test (the full path with rain, salt and additions is AutoSwgBenchCya.ts):
// the newest test at or before the hour among those known at asOf, or the first known one for an hour before every test. Floored at 10.
export function heldCya(tests: CyaTest[], asOf: number): (t: number) => number {
    const known = tests.filter(c => c.t <= asOf && c.ppm > 0).sort((a, b) => a.t - b.t);
    return (t: number) => {
        if (!known.length) return 70;
        let v = known[0].ppm;
        for (const c of known) { if (c.t <= t) v = c.ppm; else break; }
        return Math.max(v, 10);
    };
}

// Where a variant's CYA comes from: the tests alone (held at the last one), or the tests and a path between them (AutoSwgBenchCya.ts) as known at a
// moment. A plain list of tests is the held CYA. A variant uses the path only when it asks for it (cya 'path') and one is given.
export interface CyaSource { tests: CyaTest[]; path?: (asOf: number) => (t: number) => number; }
export type CyaInput = CyaTest[] | CyaSource;
export function cyaFor(v: BenchVariant, src: CyaInput, asOf: number): (t: number) => number {
    if (Array.isArray(src)) return heldCya(src, asOf);
    if (v.cya === 'path' && src.path) return src.path(asOf);
    return heldCya(src.tests || [], asOf);
}

// ---------------------------------------------------------------- variants

export type BenchSunTerm = 'none' | 'station' | 'pool' | 'poolHourHigh' | 'clearPool' | 'solarTemp';
// 'solarTemp': the solar temperature sensor's warmth over the air (an indirect sign of sun: a temperature, not a light reading) (the pool's own air sensor, else the station's), never below 0, times SOLAR_TEMP_SCALE so a
// 5 F excess reads like 500 W/m2. A forecast cannot know the sensor: it uses the forecast sun times SOLAR_F_PER_WM2 (the hourly relation of
// 2026-10-03 to 11-13, 0.68 F per 100 W/m2 of station sun; a weak one, r 0.37).
export const SOLAR_TEMP_SCALE = 100;
export const SOLAR_F_PER_WM2 = 0.0068;
export function solarExcess(r: BenchHour): number | undefined {
    const air = typeof r.airLocal === 'number' ? r.airLocal : typeof r.airFill === 'number' ? r.airFill : r.air;
    if (typeof r.solarT !== 'number' || typeof air !== 'number') return undefined;
    return Math.max(0, r.solarT - air);
}
export interface BenchVariant {
    id: string;                 // stable name; an edit keeps the id and makes a new version
    version: number;
    label?: string;
    short?: string;             // a short name of your own for lists and legends (24 characters); not set: shortNameOf makes one from the settings
    tag?: string;               // a one-character name to refer to the model by ('a', 'b', ...), given once and never changed or used again (assignTags)
    retired?: boolean;
    kind: 'live' | 'copy' | 'plain' | 'model';   // live: SWG Assist's own projection, exactly as it logged it; copy: the bench's copy of its calculation
    windowDays?: number;        // plain: the averaging window (days)
    fitDays?: number;           // model: the FC intervals of the last fitDays days are fitted (30)
    ridge?: number;             // model: ridge strength (0.5)
    minIntervals?: number;      // model: fewer intervals than this and the variant uses the 14-day plain average (5)
    minGapDays?: number;        // intervals shorter than this are not fitted or scored (0.3)
    sun?: BenchSunTerm;         // model: the sunlight term (pool)
    fcTerm?: 'fcCya' | 'fc' | 'none';   // model: the sun term times FC/CYA, FC alone, or nothing (sun alone, as the 2026-11-22 regression found best) (fcCya)
    fcPath?: 'held' | 'model';  // model: inside the gap FC is held at the start reading, or follows the model itself (model)
    cya?: 'held' | 'path';      // model: CYA held at the last test (held, also when not set) or the full path between tests (path)
    temp?: boolean;             // model: the sun term times exp(c x (T - 80 F)), T the water temperature, c fitted from TEMP_C_GRID
    rainWash?: boolean;         // model: plus b2 x the rain in inches (a wash-in demand), b2 fitted
    ph?: boolean;               // model: plus b3 x (pH - PH_REF) per day, b3 fitted (the hour's pH: the newest test before it)
    dilution?: boolean;         // any kind: FC follows the water balance (rain and added water dilute it, evaporation concentrates it, see
                                // AutoSwgBenchWater.ts), a known loss taken out before fitting and added to the projection; nothing about it is fitted
    steadyFc?: boolean;         // plain and model: the steady burn is per ppm of FC (b x FC a day) instead of a flat b a day; a plain variant's average
                                // is then the consumption over the FC-days of its window (plainRate), and the projection follows FC hour by hour.
                                // copy: SWG Assist's burn average divided by the mean FC of its window (windowFc) and burned per ppm of FC hour by
                                // hour (livePath fcRef); everything else is SWG Assist's own calculation. A bench test: it cannot drive SWG Assist
}

// SWG Assist's own projection, exactly as it logged it (its projected FC points and the numbers of its calculation): the exact model. Model a
// (id 'live') was that until version 2, which is the bench's copy of the calculation; its version 1 scores moved here (migrateLiveVariant).
export const EXACT_VARIANT = 'swgAssist';
export const DEFAULT_VARIANTS: BenchVariant[] = [
    { id: 'live', version: 2, kind: 'copy', label: 'SWG Assist\'s own calculation, run by the bench with every setting and input SWG Assist uses (daylight-weighted burn average)' },
    { id: 'plain14', version: 1, kind: 'plain', windowDays: 14, label: '14-day average' },
    { id: 'plain7', version: 1, kind: 'plain', windowDays: 7, label: '7-day average' },
    // version 2 of the models: the CYA path between tests (version 1 held CYA at the last test; sun-cya-30-heldCYA keeps that one going)
    { id: 'sun-cya-30', version: 2, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun x FC/CYA, 30-day fit' },
    { id: 'sun-cya-30-heldCYA', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'held', label: 'Pool sun x FC/CYA, CYA held at the last test' },
    { id: 'sun-cya-30-station', version: 2, kind: 'model', sun: 'station', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Station sun x FC/CYA, 30-day fit' },
    { id: 'sun-cya-30-hourHigh', version: 2, kind: 'model', sun: 'poolHourHigh', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun (hour highs) x FC/CYA, 30-day fit' },
    { id: 'sun-cya-30-temp', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', temp: true, label: 'Pool sun x FC/CYA x water temperature, 30-day fit' },
    { id: 'sun-cya-30-rainwash', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', rainWash: true, label: 'Pool sun x FC/CYA plus rain wash-in, 30-day fit' },
    { id: 'sun-cya-14', version: 2, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 14, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun x FC/CYA, 14-day fit' },
    { id: 'sun-cya-45', version: 2, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun x FC/CYA, 45-day fit' },
    // FC diluted by rain and concentrated by evaporation (the water balance), physical, not fitted (2026-11-20: the rain wash-in's fitted b2 of about
    // 0.2 ppm an inch is FC x 1.96% an inch, the dilution)
    { id: 'live-dil', version: 1, kind: 'live', dilution: true, label: 'SWG Assist\'s own projection plus the water balance' },
    { id: 'plain14-dil', version: 1, kind: 'plain', windowDays: 14, dilution: true, label: '14-day average plus the water balance' },
    { id: 'sun-cya-30-dil', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', dilution: true, label: 'Pool sun x FC/CYA plus the water balance, 30-day fit' },
    // from the multiple regression on every logged category (2026-11-22, 84 test pairs): sun on the water and pH were the only terms that predicted
    // better out of sample; FC/CYA added nothing beyond the sun. sun-45 drops FC/CYA from sun-cya-45; sun-ph-45 adds the pH term to it.
    { id: 'sun-45', version: 1, kind: 'model', sun: 'pool', fcTerm: 'none', fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun alone, 45-day fit' },
    // the solar temperature sensor's warmth over the air as the sun term (2026-11-22): an indirect sign of sun, read at the pool, not at the station. They fall back to
    // the 14-day average until the sensor log covers enough test pairs in their 45 days.
    { id: 'solar-45', version: 1, kind: 'model', sun: 'solarTemp', fcTerm: 'none', fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Solar sensor alone, 45-day fit' },
    { id: 'solar-cya-45', version: 1, kind: 'model', sun: 'solarTemp', fcTerm: 'fcCya', fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Solar sensor x FC/CYA, 45-day fit' },
    { id: 'sun-ph-45', version: 1, kind: 'model', sun: 'pool', fcTerm: 'none', ph: true, fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', label: 'Pool sun plus pH (the regression), 45-day fit' },
    { id: 'sun-cya-45-dil', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 45, ridge: 0.5, fcPath: 'model', cya: 'path', dilution: true, label: 'Pool sun x FC/CYA plus the water balance, 45-day fit' },
    // 2026-12-08: the burn per ppm of FC (the Dec trip: the burn at FC 15 after the return, 0.78 a day with the SWG at 0%, against 0.50 at FC 10 before it)
    { id: 'plain14-fc', version: 1, kind: 'plain', windowDays: 14, steadyFc: true, label: '14-day average per ppm of FC (the burn rises with FC)' },
    { id: 'plain14-fc-dil', version: 1, kind: 'plain', windowDays: 14, steadyFc: true, dilution: true, label: '14-day average per ppm of FC plus the water balance' },
    { id: 'sun-cya-30-fcsteady', version: 1, kind: 'model', sun: 'pool', fcTerm: 'fcCya', fitDays: 30, ridge: 0.5, fcPath: 'model', cya: 'path', steadyFc: true, label: 'Pool sun x FC/CYA plus a steady burn per ppm of FC, 30-day fit' },
    // 2026-12-08: model a's replay misses ran with the FC it started from (correlation -0.50 between the start FC and the miss a day over 76 tests):
    // its one burn rate is too high at low FC and too low at high FC. The same calculation with its burn per ppm of FC, as a bench test.
    { id: 'live-fc', version: 1, kind: 'copy', steadyFc: true, label: 'SWG Assist\'s own calculation with its burn per ppm of FC (a bench test)' },
    // 2026-11-22: SWG Assist's own projection as a model of its own, a step toward choosing the model SWG Assist uses
    { id: EXACT_VARIANT, version: 1, kind: 'live', label: 'SWG Assist\'s projection as it ran (the built-in calculation or the active model in use at each check)' },
];

// Model a (id 'live') as stored before version 2 was SWG Assist's own projection (kind live). It becomes the bench's copy of the calculation, at the
// next version and with its tag; true when it changed (its old scores then move to EXACT_VARIANT, see moveLiveScores).
export function migrateLiveVariant(variants: BenchVariant[]): boolean {
    const k = variants.findIndex(v => v.id === 'live' && v.kind === 'live');
    if (k < 0) return false;
    const old = variants[k];
    const d = DEFAULT_VARIANTS.find(v => v.id === 'live') as BenchVariant;
    const v: BenchVariant = Object.assign({}, d, { version: Math.max(d.version, old.version + 1) });
    if (old.tag) v.tag = old.tag;
    if (old.retired) v.retired = true;
    if (old.dilution) v.dilution = true;
    variants[k] = v;
    return true;
}
// The live scores of model a before version 2 were SWG Assist's own projection: they become version 1 of EXACT_VARIANT. Returns how many moved.
export function moveLiveScores(rows: { id: string; v: number; mode: string; replay?: boolean }[], before: number): number {
    let n = 0;
    for (const r of rows) if (r && r.id === 'live' && r.v < before && r.mode === 'live' && !r.replay) { r.id = EXACT_VARIANT; r.v = 1; n++; }
    return n;
}

// A short name for lists and legends, made from how the model calculates unless it has one of its own: 'sun x FC/CYA 30d', 'solar 45d',
// 'flat avg 14d', 'sun x FC/CYA +water 30d'. The fit details (ridge, the fewest intervals, the shortest gap) are left out; the label and the id say more.
// The bench's copy of SWG Assist's calculation ('copy') is a daylight-weighted burn average over SWG Assist's window, `liveDays` (its windowDays
// setting); a plain model is a flat average (the same burn by day and by night) over its own window. SWG Assist's own projection ('live') is itself.
export function shortNameOf(v: BenchVariant, liveDays: number = 14): string {
    if (v.short) return v.short;
    const water = v.dilution ? ' +water' : '';
    if (v.kind === 'live') return 'SWG Assist' + water;
    if (v.kind === 'copy') return `day-weighted ${v.steadyFc ? 'per-FC ' : ''}avg${water} ${liveDays}d`;
    if (v.kind === 'plain') return `${v.steadyFc ? 'per-FC' : 'flat'} avg${water} ${v.windowDays || 14}d`;
    const sun: { [k: string]: string } = { pool: 'sun', station: 'station sun', poolHourHigh: 'hour-high sun', clearPool: 'clear-sky sun', solarTemp: 'solar', none: 'no sun' };
    let s = sun[v.sun || 'pool'] || String(v.sun);
    if (v.fcTerm === 'fc') s += ' x FC';
    else if (v.fcTerm !== 'none') s += ' x FC/CYA';
    if (v.temp) s += ' x temp';
    if (v.rainWash) s += ' +rain';
    if (v.ph) s += ' +pH';
    if (v.cya !== 'path') s += ' held CYA';
    if (v.fcPath === 'held') s += ' held FC';
    if (v.steadyFc) s += ' +b x FC';
    return `${s}${water} ${v.fitDays || 30}d`;
}

// The one-character names of the models, in the order they are given: a to z, then A to Z, then 0 to 9.
export const VARIANT_TAGS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
// Gives each model without a tag the next one not yet taken, in list order, and keeps the ones it has (a duplicate keeps the first holder's and
// the later one gets a new one). A model is never removed from the list (a retired one keeps its tag), so a tag is never used twice. True when
// it gave any. Past the 62 tags a model has none.
export function assignTags(variants: BenchVariant[]): boolean {
    const taken = new Set<string>();
    for (const v of variants) {
        if (v.tag && !taken.has(v.tag)) taken.add(v.tag);
        else if (v.tag) delete v.tag;
    }
    let changed = false, k = 0;
    for (const v of variants) {
        if (v.tag) continue;
        while (k < VARIANT_TAGS.length && taken.has(VARIANT_TAGS[k])) k++;
        if (k >= VARIANT_TAGS.length) break;
        v.tag = VARIANT_TAGS[k];
        taken.add(v.tag);
        changed = true;
    }
    return changed;
}

// What a forecast knows at a check: the recent clearness, and when a weather forecast was saved at the check (AutoSwgBenchForecast.ts), its hours
// keyed by their end: the sun (W/m2, at the station), the rain (inches) and the water balance factor of the hour. A number is the clearness alone.
export interface ForecastHour { sun?: number; rain?: number; dil?: number; }
export interface BenchForecast { clearness?: number; hours?: Map<number, ForecastHour>; }
export type ForecastInput = number | BenchForecast;
function forecastOf(f: ForecastInput | undefined): BenchForecast | undefined {
    if (typeof f === 'number') return { clearness: f };
    return f && (typeof f.clearness === 'number' || f.hours) ? f : undefined;
}
// The sunlight term of an hour (W/m2) for a variant; undefined when the hour lacks the input. A forecast uses its own sun for the hour when it has
// one, else the clear sky times the recent clearness.
export function sunTerm(r: BenchHour, term: BenchSunTerm, forecastClearness?: ForecastInput): number | undefined {
    if (term === 'none') return 0;
    const fc = forecastOf(forecastClearness);
    if (fc) {
        const h = fc.hours ? fc.hours.get(r.t) : undefined;
        let s: number | undefined;
        if (h && typeof h.sun === 'number') s = h.sun;
        else if (typeof fc.clearness === 'number') s = r.clear * fc.clearness;
        if (typeof s !== 'number') return r.clear > 20 ? undefined : 0;
        if (term === 'solarTemp') return s * SOLAR_F_PER_WM2 * SOLAR_TEMP_SCALE;
        return term === 'station' ? s : s * r.frac;
    }
    switch (term) {
        case 'station': return r.sun;
        case 'pool': return typeof r.sun === 'number' ? r.sun * r.frac : undefined;
        case 'poolHourHigh': return typeof r.sunHigh === 'number' ? r.sunHigh * r.frac : undefined;
        case 'clearPool': return r.clear * r.frac * (typeof r.clearness === 'number' ? Math.min(1.2, r.clearness) : 1);
        case 'solarTemp': { const e = solarExcess(r); return typeof e === 'number' ? e * SOLAR_TEMP_SCALE : typeof r.solarFill === 'number' ? r.solarFill * SOLAR_TEMP_SCALE : undefined; }
    }
    return undefined;
}

// The clearness of the last `days` days before asOf: the station's sun over the clear-sky sun, over the daylight hours that have both.
export function recentClearness(rows: BenchHour[], asOf: number, days: number = 7): number | undefined {
    let s = 0, c = 0;
    for (let i = firstRowAfter(rows, asOf - days * DAY_MS); i < rows.length && rows[i].t <= asOf; i++) {
        const r = rows[i];
        if (typeof r.sun !== 'number' || !(r.clear > 20)) continue;
        s += r.sun; c += r.clear;
    }
    return c > 0 ? s / c : undefined;
}

// c: the temperature factor's coefficient (per F) when the variant has one; b2: the rain wash-in (ppm per inch) when it has one.
// A copy model's fit: b is SWG Assist's burn average (per daylight-weighted day), w its weight, avgDil the dilution a day that average holds.
// n: the ordinary intervals fitted; nLong: the long ones (trip-length gaps, see fitVariant) fitted as well
export interface Fit { a: number; b: number; n: number; nLong?: number; c?: number; b2?: number; b3?: number; fallback?: 'plain14'; plainRate?: number; w?: number; avgDil?: number;
    // the copy (model a): SWG Assist's own FC at the check and the test it projected from
    fcNow?: number; from?: number;
    // the per-FC copy (steadyFc): the mean FC of SWG Assist's burn window, its burn average is divided by (windowFc)
    fcRef?: number; }
// The pH the pH term is taken around: an hour with no pH test before it counts as this (no effect).
export const PH_REF = 7.8;
// The pH term of a span: the sum over its hours (ending in (t1, t2]) of (pH - PH_REF) / 24, so b3 reads as ppm a day per pH unit. `phOf` gives an
// hour's pH (the rows' own when not given; a forecast holds the last one known).
export function phBetween(rows: BenchHour[], t1: number, t2: number, phOf?: (i: number) => number | undefined): number {
    let s = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t <= t2; i++) {
        const p = phOf ? phOf(i) : rows[i].ph;
        if (typeof p === 'number') s += (p - PH_REF) / 24;
    }
    return s;
}
// The FC factor of the sun term for a variant.
function fcFactor(v: BenchVariant, fc: number, cya: number): number { return v.fcTerm === 'none' ? 1 : v.fcTerm === 'fc' ? Math.max(fc, 0.5) : Math.max(fc, 0.5) / cya; }

// The water temperature the temperature factor is taken around (F), and the coefficients the fit tries (per F).
export const TEMP_REF_F = 80;
export const TEMP_C_GRID = [-0.02, 0, 0.02, 0.04, 0.06, 0.08, 0.1];
// The water temperature of row i: its own, or the newest one in the 72 hours before it; undefined when there is none.
export function rowTemp(rows: BenchHour[], i: number): number | undefined {
    for (let j = Math.min(i, rows.length - 1); j >= 0 && j > i - 72; j--) if (typeof rows[j].temp === 'number') return rows[j].temp;
    return undefined;
}
function tempFactor(rows: BenchHour[], i: number, c: number | undefined, heldTemp?: number): number {
    if (!c) return 1;
    const T = typeof heldTemp === 'number' ? heldTemp : rowTemp(rows, i);
    return typeof T === 'number' ? Math.exp(c * (T - TEMP_REF_F)) : 1;
}
// The rain (inches) of the hours that end in (t1, t2].
export function rainBetween(rows: BenchHour[], t1: number, t2: number): number {
    let s = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t <= t2; i++) if (typeof rows[i].rain === 'number') s += rows[i].rain;
    return s;
}

// The FC the water balance takes (+) or gives back (-) between two moments, with FC from `fcAt`: each hour FC x (1 - its factor), the end hours for
// the part inside. `dilAt(i)` is a row's factor (the rows' own `dil` when not given; a forecast passes its own).
export function dilutionLoss(rows: BenchHour[], t1: number, t2: number, fcAt: (t: number) => number, dilAt?: (i: number) => number | undefined): number {
    let s = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t - HOUR_MS < t2; i++) {
        const r = rows[i];
        const d = dilAt ? dilAt(i) : r.dil;
        if (typeof d !== 'number' || d === 1) continue;
        const part = (Math.min(r.t, t2) - Math.max(r.t - HOUR_MS, t1)) / HOUR_MS;
        if (part > 0) s += Math.max(0, fcAt(r.t)) * (1 - d) * part;
    }
    return s;
}
// The FC lost to the water balance over an interval, FC straight between its two readings.
export function intervalDilution(iv: Interval, rows: BenchHour[]): number {
    return dilutionLoss(rows, iv.t1, iv.t2, t => iv.f1 + (iv.f2 - iv.f1) * (t - iv.t1) / (iv.t2 - iv.t1));
}

// The sun feature of a span: the sum over its hours of FC/CYA x S / 1000 (times the temperature factor with `c`), with FC from `fcAt`. Undefined when
// an hour in sunlight lacks the input. A forecast holds the water temperature at `heldTemp`.
// With the solar sensor some hours may be filled (fillSensorGaps): the span is used only when SOLAR_MIN_REAL of its clear-sky sun fell in hours with a
// real reading, and `real`, when given, is set to that share (1 for every other term, and for a forecast).
export function sunFeature(v: BenchVariant, rows: BenchHour[], t1: number, t2: number, cya: (t: number) => number, fcAt: (t: number) => number, forecastClearness?: ForecastInput, c?: number, heldTemp?: number, real?: { share: number }): number | undefined {
    const term = v.sun || 'pool';
    const counts = term === 'solarTemp' && !forecastOf(forecastClearness);
    let s = 0, all = 0, measured = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t <= t2; i++) {
        const r = rows[i];
        const sun = sunTerm(r, term, forecastClearness);
        if (typeof sun !== 'number') {
            if (r.clear > 20) return undefined;
            continue;
        }
        if (counts && r.clear > 20) { all += r.clear; if (typeof solarExcess(r) === 'number') measured += r.clear; }
        s += fcFactor(v, fcAt(r.t), v.fcTerm === 'none' ? 1 : cya(r.t)) * sun / 1000 * tempFactor(rows, i, c, heldTemp);
    }
    const share = counts && all > 0 ? measured / all : 1;
    if (share < SOLAR_MIN_REAL) return undefined;
    if (real) real.share = share;
    return s;
}

// Ridge least squares without an intercept: minimizes |Xw - y|^2 + ridge |w|^2.
export function ridgeSolve(X: number[][], y: number[], ridge: number): number[] {
    const n = X.length ? X[0].length : 0;
    const A: number[][] = [], v: number[] = [];
    for (let a = 0; a < n; a++) {
        A.push([]);
        for (let b = 0; b < n; b++) { let s = a === b ? ridge : 0; for (const r of X) s += r[a] * r[b]; A[a].push(s); }
        let s = 0; for (let k = 0; k < X.length; k++) s += X[k][a] * y[k]; v.push(s);
    }
    for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
        [A[c], A[p]] = [A[p], A[c]]; [v[c], v[p]] = [v[p], v[c]];
        for (let r = 0; r < n; r++) {
            if (r === c || !A[c][c]) continue;
            const m = A[r][c] / A[c][c];
            for (let k = 0; k < n; k++) A[r][k] -= m * A[c][k];
            v[r] -= m * v[c];
        }
    }
    return v.map((x, c) => A[c][c] ? x / A[c][c] : 0);
}

// The app's flat average as of `asOf`: the consumption since the newest reading at least `windowDays` old (or the oldest there is), per day.
// `intervals` are every consecutive pair of readings, oldest first; only those that end at or before asOf count. With `perFc` the same consumption
// over the same intervals' FC-days (fcDays): the average per ppm of FC, per day.
export function plainRate(intervals: Interval[], asOf: number, windowDays: number, netOf?: (iv: Interval) => number, perFc?: boolean): number | undefined {
    const known = intervals.filter(iv => iv.t2 <= asOf);
    if (!known.length) return undefined;
    const last = known[known.length - 1].t2;
    let j = known.length - 1;
    while (j > 0 && known[j].t1 > last - windowDays * DAY_MS) j--;
    const span = (last - known[j].t1) / DAY_MS;
    if (!(span > 0)) return undefined;
    let c = 0, fd = 0;
    for (let k = j; k < known.length; k++) { c += consumption(known[k]) - (netOf ? netOf(known[k]) : 0); fd += fcDays(known[k]); }
    if (perFc) return fd > 0 ? c / fd : undefined;
    return c / span;
}
// The mean FC over the same window as plainRate (its FC-days over its days): the FC a flat burn average of that window was burned at. The per-FC
// copy of SWG Assist's calculation divides its burn by this (livePath fcRef). Undefined with no interval or an FC of 0.
export function windowFc(intervals: Interval[], asOf: number, windowDays: number): number | undefined {
    const known = intervals.filter(iv => iv.t2 <= asOf);
    if (!known.length) return undefined;
    const last = known[known.length - 1].t2;
    let j = known.length - 1;
    while (j > 0 && known[j].t1 > last - windowDays * DAY_MS) j--;
    const span = (last - known[j].t1) / DAY_MS;
    if (!(span > 0)) return undefined;
    let fd = 0;
    for (let k = j; k < known.length; k++) fd += fcDays(known[k]);
    return fd > 0 ? fd / span : undefined;
}

// Fits a model variant as of `asOf` on the intervals that lie within its last fitDays days (FC linear between the two readings of each).
// Fewer than minIntervals usable intervals: the fit falls back to the 14-day plain average. With the temperature factor every c of TEMP_C_GRID is
// fitted and the one with the smallest squared error is kept; with the rain wash-in the rain of each interval is a third column.
// `skip` leaves intervals out of the fit (the bench's flagged ones: a long gap or thin inputs); the plain fallback still sees every interval.
// `longDays` (the bench passes the scoring's maxGapDays, with a `skip` that keeps the trip-length gaps): an interval longer than this is a long one
// (a vacation). It is fitted even when it begins before the window, counting by the share of it inside the window (times its real share), and it never
// counts toward minIntervals: one long interval says much about the average burn but little about the day-to-day sun, so a model still needs its
// minIntervals ordinary intervals to fit (2026-12-08: a two-week trip left the 14-day models with one interval and dropped the trip at the window edge).
export function fitVariant(v: BenchVariant, intervals: Interval[], rows: BenchHour[], cyaTests: CyaInput, asOf: number, skip?: (iv: Interval) => boolean, longDays?: number): Fit | undefined {
    const L = (v.fitDays || 30) * DAY_MS, minGap = (typeof v.minGapDays === 'number' ? v.minGapDays : 0.3) * DAY_MS;
    const cya = cyaFor(v, cyaTests, asOf);
    const isLong = (iv: Interval) => typeof longDays === 'number' && gapDays(iv) > longDays;
    const usable = intervals.filter(iv => !(iv.t2 > asOf || (isLong(iv) ? iv.t2 <= asOf - L : iv.t1 < asOf - L) || iv.t2 - iv.t1 <= minGap) && !(skip && skip(iv)));
    const ridge = typeof v.ridge === 'number' ? v.ridge : 0.5;
    let best: { w: number[]; c: number; n: number; nLong: number; sse: number } | undefined, nUsed = 0;
    for (const c of v.temp ? TEMP_C_GRID : [0]) {
        const X: number[][] = [], y: number[] = [], wt: number[] = [];
        let nShort = 0, nLong = 0;
        for (const iv of usable) {
            const real = { share: 1 };
            const s = sunFeature(v, rows, iv.t1, iv.t2, cya, t => iv.f1 + (iv.f2 - iv.f1) * (t - iv.t1) / (iv.t2 - iv.t1), undefined, c, undefined, real);
            if (typeof s !== 'number') continue;
            const x = [s, v.steadyFc ? fcDays(iv) : gapDays(iv)];
            if (v.rainWash) x.push(rainBetween(rows, iv.t1, iv.t2));
            if (v.ph) x.push(phBetween(rows, iv.t1, iv.t2));
            const inside = isLong(iv) ? (iv.t2 - Math.max(iv.t1, asOf - L)) / (iv.t2 - iv.t1) : 1;
            if (isLong(iv)) nLong++; else nShort++;
            X.push(x); y.push(consumption(iv) - (v.dilution ? intervalDilution(iv, rows) : 0)); wt.push(real.share * inside);
        }
        // an interval with filled sensor hours (or a long one partly before the window) counts by its weight (weighted least squares: its row and
        // target times the root of the weight)
        if (wt.some(x => x < 1)) for (let k = 0; k < X.length; k++) { const q = Math.sqrt(wt[k]); X[k] = X[k].map(x => x * q); y[k] *= q; }
        nUsed = nShort;
        if (nShort < (v.minIntervals || 5)) { best = undefined; break; }
        const w = ridgeSolve(X, y, ridge);
        let sse = 0;
        for (let k = 0; k < X.length; k++) { let p = 0; for (let j = 0; j < w.length; j++) p += X[k][j] * w[j]; sse += (y[k] - p) * (y[k] - p); }
        if (!best || sse < best.sse - 1e-9) best = { w: w, c: c, n: nShort, nLong: nLong, sse: sse };
    }
    if (!best) {
        const r = plainRate(intervals, asOf, 14, v.dilution ? (iv => intervalDilution(iv, rows)) : undefined, v.steadyFc);
        return typeof r === 'number' ? { a: 0, b: r, n: nUsed, fallback: 'plain14', plainRate: r } : undefined;
    }
    const fit: Fit = { a: best.w[0], b: best.w[1], n: best.n };
    if (best.nLong) fit.nLong = best.nLong;
    if (v.temp) fit.c = best.c;
    if (v.rainWash) fit.b2 = best.w[2];
    if (v.ph) fit.b3 = best.w[v.rainWash ? 3 : 2];
    return fit;
}

// The loss a variant projects from a reading (t1, f1) to t2 with a fit. With fcPath 'model' FC inside the gap follows the projection itself (the
// generation from the rows less the projected loss, hour by hour); with 'held' it stays at f1. `forecastClearness` makes it a forecast: the recent
// clearness alone (a number: no rain, as before 2026-11-20), or a saved weather forecast (its sun, rain and water balance by hour).
// A forecast holds the water temperature at the last one known at asOf. With `dilution` the water balance's loss is added (the rows' factors, or the
// forecast's).
// `trace` is told the projected FC at the end of each hour (fcPath 'model' only), for the History panel's projection lines.
export function projectLoss(v: BenchVariant, fit: Fit, rows: BenchHour[], cyaTests: CyaInput, asOf: number, t1: number, f1: number, t2: number, forecastClearness?: ForecastInput, trace?: (t: number, fc: number) => void): number | undefined {
    const days = (t2 - t1) / DAY_MS;
    const fcst = forecastOf(forecastClearness);
    const forecast = !!fcst;
    const fhour = (i: number): ForecastHour | undefined => fcst && fcst.hours ? fcst.hours.get(rows[i].t) : undefined;
    const rainOf = (i: number): number => {
        if (!forecast) return typeof rows[i].rain === 'number' ? rows[i].rain : 0;
        const h = fhour(i);
        return h && typeof h.rain === 'number' ? h.rain : 0;
    };
    const dilAt = (i: number): number | undefined => {
        if (!forecast) return rows[i].dil;
        const h = fhour(i);
        return h ? h.dil : undefined;
    };
    if (fit.fallback === 'plain14') return plainLoss(v, fit.b, rows, t1, f1, t2, dilAt);
    const cya = cyaFor(v, cyaTests, asOf);
    const heldTemp = forecast && fit.c ? rowTemp(rows, firstRowAfter(rows, asOf) - 1) : undefined;
    // the rain wash-in: the rain that happened (nowcast) or the forecast's (a forecast without one expects no rain)
    const b2 = typeof fit.b2 === 'number' ? fit.b2 : 0;
    // the pH term: the rows' pH (nowcast), or the last pH known at asOf held (a forecast)
    const b3 = typeof fit.b3 === 'number' ? fit.b3 : 0;
    const heldPh = forecast && b3 ? rows[Math.max(0, firstRowAfter(rows, asOf) - 1)].ph : undefined;
    const phOf = (i: number): number | undefined => forecast ? heldPh : rows[i].ph;
    if (v.fcPath === 'held') {
        const s = sunFeature(v, rows, t1, t2, cya, () => f1, forecastClearness, fit.c, heldTemp);
        if (typeof s !== 'number') return undefined;
        let rain = 0;
        if (b2) for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t <= t2; i++) rain += rainOf(i);
        return fit.a * s + fit.b * (v.steadyFc ? Math.max(0, f1) : 1) * days + b2 * rain + (b3 ? b3 * phBetween(rows, t1, t2, phOf) : 0) + (v.dilution ? dilutionLoss(rows, t1, t2, () => f1, dilAt) : 0);
    }
    let fc = f1, loss = 0, t = t1;
    const term = v.sun || 'pool';
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t - HOUR_MS < t2; i++) {
        const r = rows[i];
        const end = Math.min(r.t, t2);
        const part = (end - Math.max(r.t - HOUR_MS, t1)) / HOUR_MS;
        if (!(part > 0)) continue;
        // the sun counts for whole hours that end inside the gap, as in the fit
        let sunLoss = 0;
        if (r.t <= t2) {
            const sun = sunTerm(r, term, forecastClearness);
            if (typeof sun !== 'number') { if (r.clear > 20) return undefined; }
            else sunLoss = fit.a * fcFactor(v, fc, v.fcTerm === 'none' ? 1 : cya(r.t)) * sun / 1000 * tempFactor(rows, i, fit.c, heldTemp);
            if (b2) sunLoss += b2 * rainOf(i);
            if (b3) { const p = phOf(i); if (typeof p === 'number') sunLoss += b3 * (p - PH_REF) / 24; }
        }
        let step = sunLoss + fit.b * (v.steadyFc ? Math.max(0, fc) : 1) * part / 24;
        if (v.dilution) { const d = dilAt(i); if (typeof d === 'number') step += Math.max(0, fc) * (1 - d) * part; }
        loss += step;
        fc = Math.max(0, fc + r.gen * part - step);
        if (trace) trace(end, fc);
        t = end;
    }
    // a gap that runs past the rows: the steady part only
    if (t < t2) loss += fit.b * (v.steadyFc ? Math.max(0, fc) : 1) * (t2 - t) / DAY_MS;
    return loss;
}

// The rows carried on past their end to `until`, hour by hour, for a projection ahead: each new hour repeats the sun geometry of the same hour a
// day earlier, with no weather of its own (a forecast supplies it). The chlorine made: with `plan` (the SWG % in force: its ppm a day and run
// hours) the plan's ppm a day, spread over the hours of the day the cell ran in the last week (or, when it did not run, over the run hours
// centred on 12:10 local time, as for the SWG entries); 0 at 0%. Without a plan each hour repeats the chlorine of the same hour a day earlier.
// 2026-12-06: that repeat carried the trip's 18% into the days after SWG Assist set 0%, and every bench line rose while FC was falling.
export function extendRows(rows: BenchHour[], until: number, plan?: { ppmPerDay: number; hrs: number }): BenchHour[] {
    if (!rows.length) return rows;
    const out = rows.slice();
    const n0 = rows.length;
    for (let t = rows[rows.length - 1].t + HOUR_MS; t <= until; t += HOUR_MS) {
        const prev = out[out.length - 24] || out[out.length - 1];
        out.push({ t: t, gen: prev.gen, genFrom: prev.genFrom, frac: prev.frac, clear: prev.clear, temp: prev.temp, ph: out[out.length - 1].ph });
    }
    if (!plan || !isFinite(plan.ppmPerDay)) return out;
    const ppm = Math.max(0, plan.ppmPerDay);
    // the cell's hours: the chlorine made by hour of the day over the last week
    const slot = (t: number) => Math.floor((((t - HOUR_MS) % DAY_MS) + DAY_MS) % DAY_MS / HOUR_MS);
    const shape = new Array(24).fill(0);
    for (let i = Math.max(0, n0 - 7 * 24); i < n0; i++) if (rows[i].gen > 0) shape[slot(rows[i].t)] += rows[i].gen;
    const sum = shape.reduce((a, b) => a + b, 0);
    for (let i = n0; i < out.length; i++) {
        const r = out[i];
        let gen = 0;
        if (ppm > 0 && sum > 0) gen = ppm * shape[slot(r.t)] / sum;
        else if (ppm > 0 && plan.hrs > 0) {
            const d = new Date(r.t - HOUR_MS);
            const startMin = d.getHours() * 60 + d.getMinutes();
            const lo = 12 * 60 + 10 - plan.hrs * 30, hi = 12 * 60 + 10 + plan.hrs * 30;
            gen = ppm / plan.hrs * Math.max(0, Math.min(startMin + 60, hi) - Math.max(startMin, lo)) / 60;
        }
        out[i] = Object.assign({}, r, { gen: gen, genFrom: 'swg' });
    }
    return out;
}
// The SWG entry in force at `t` (the newest at or before it), as the plan for the hours ahead.
export function swgPlanAt(entries: { ts: number; ppmPerDay: number; hrs: number }[], t: number): { ppmPerDay: number; hrs: number } | undefined {
    let best: { ts: number; ppmPerDay: number; hrs: number } | undefined;
    for (const e of entries || []) if (e && isFinite(e.ts) && e.ts <= t && (!best || e.ts >= best.ts)) best = e;
    return best && typeof best.ppmPerDay === 'number' ? { ppmPerDay: best.ppmPerDay, hrs: best.hrs } : undefined;
}
// A plain variant's FC hour by hour from (t1, f1) to t2: the rows' chlorine less the rate (times FC with steadyFc), and the water balance with
// `dilution`. `dilAt` is a row's factor (a forecast's for hours ahead).
export function plainPath(v: BenchVariant, rate: number, rows: BenchHour[], t1: number, f1: number, t2: number, dilAt: (i: number) => number | undefined, trace: (t: number, fc: number) => void): number {
    return plainWalk(v, rate, rows, t1, f1, t2, dilAt, trace).fc;
}
function plainWalk(v: BenchVariant, rate: number, rows: BenchHour[], t1: number, f1: number, t2: number, dilAt: (i: number) => number | undefined, trace?: (t: number, fc: number) => void): { fc: number; loss: number; t: number } {
    let fc = f1, loss = 0, t = t1;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t - HOUR_MS < t2; i++) {
        const r = rows[i];
        const end = Math.min(r.t, t2);
        const part = (end - Math.max(r.t - HOUR_MS, t1)) / HOUR_MS;
        if (!(part > 0)) continue;
        let step = rate * (v.steadyFc ? Math.max(0, fc) : 1) * part / 24;
        if (v.dilution) { const d = dilAt(i); if (typeof d === 'number') step += Math.max(0, fc) * (1 - d) * part; }
        loss += step;
        fc = Math.max(0, fc + r.gen * part - step);
        if (trace) trace(end, fc);
        t = end;
    }
    return { fc: fc, loss: loss, t: t };
}
// The loss a plain rate projects from (t1, f1) to t2 (also a model's plain fallback). Flat: the rate times the gap, plus the water balance with FC held
// at f1 (as before steadyFc). With steadyFc FC follows the rows' chlorine less the loss hour by hour (plainPath), and a gap that runs past the rows
// keeps the last FC. `dilAt` is a row's factor (the rows' own when not given).
export function plainLoss(v: BenchVariant, rate: number, rows: BenchHour[], t1: number, f1: number, t2: number, dilAt?: (i: number) => number | undefined): number {
    if (!v.steadyFc) return rate * (t2 - t1) / DAY_MS + (v.dilution ? dilutionLoss(rows, t1, t2, () => f1, dilAt) : 0);
    const w = plainWalk(v, rate, rows, t1, f1, t2, dilAt || (i => rows[i].dil));
    return w.loss + (w.t < t2 ? rate * Math.max(0, w.fc) * (t2 - w.t) / DAY_MS : 0);
}

// ---------------------------------------------------------------- replay (as the 2026-11-13 offline run did it)

export interface ReplayRow { t1: number; t2: number; days: number; f1: number; test: number; proj: number; actual: number; miss: number; fit?: Fit; }

// Scores a variant on every interval of `intervals` (consecutive readings) that starts in [from, to): it is fitted as of the start reading and projects
// the loss to the next one (nowcast, from the rows' weather). Plain variants use their window. Live variants are not replayed here.
export function replayVariant(v: BenchVariant, intervals: Interval[], rows: BenchHour[], cyaTests: CyaInput, from: number, to: number, firstFitFrom: number = -Infinity): ReplayRow[] {
    const out: ReplayRow[] = [];
    const minGap = (typeof v.minGapDays === 'number' ? v.minGapDays : 0.3) * DAY_MS;
    for (const iv of intervals) {
        if (iv.t1 < from || iv.t1 >= to || iv.t2 - iv.t1 <= minGap || iv.t1 <= firstFitFrom) continue;
        let proj: number | undefined, fit: Fit | undefined;
        if (v.kind === 'plain') {
            const r = plainRate(intervals, iv.t1, v.windowDays || 14, v.dilution ? (x => intervalDilution(x, rows)) : undefined, v.steadyFc);
            if (typeof r === 'number') proj = plainLoss(v, r, rows, iv.t1, iv.f1, iv.t2);
        }
        else if (v.kind === 'model') {
            fit = fitVariant(v, intervals.filter(x => x.t1 >= firstFitFrom), rows, cyaTests, iv.t1);
            if (fit) proj = projectLoss(v, fit, rows, cyaTests, iv.t1, iv.t1, iv.f1, iv.t2);
        }
        if (typeof proj !== 'number') continue;
        const actual = consumption(iv);
        out.push({ t1: iv.t1, t2: iv.t2, days: gapDays(iv), f1: iv.f1, test: iv.f2, proj: iv.f1 + iv.gen - proj, actual: actual, miss: proj - actual, fit: fit });
    }
    return out;
}

// ---------------------------------------------------------------- statistics

// A small seeded random generator (mulberry32), so bootstraps and simulations repeat exactly.
export function seededRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// The p quantile with linear interpolation between the sorted values.
export function quantile(xs: number[], p: number): number {
    if (!xs.length) return NaN;
    const s = xs.slice().sort((a, b) => a - b);
    const k = (s.length - 1) * p, f = Math.floor(k), c = Math.min(f + 1, s.length - 1);
    return s[f] + (s[c] - s[f]) * (k - f);
}

// ---------------------------------------------------------------- pairs the bench cannot score fairly
//
// The same rule for the live projection and every challenger, live and replay. A flagged pair stays in the scores file and on the page (its `flags`), but
// is left out of the headline figures and the paired difference against live, and counted apart:
//   longGap      the gap is longer than maxGapDays
//   thinInputs   under minCoverage of its hours have every input (generation, pump time, sun) whose log had begun by then
//   implausible  the projection is below zero, or above the start reading plus the chlorine credited over the gap (a negative burn)
// Long-gap and thin-input intervals are also left out of the model fits (judged on the inputs, never on the miss). A gap band's half-width and MAE are
// shown only from minGapN pairs on; below that only its count.
// Trips (2026-12-08): a gap longer than maxGapDays and up to tripGapDays is a trip. Its interval is fitted after all (as a long one, see fitVariant), and
// its pairs, still flagged longGap and out of the headline figures, are scored apart on the scoreboard's trip view (tripPairs, tripSummary). A gap
// longer than tripGapDays is left out of both. tripGapDays at or below maxGapDays turns trips off.
export interface ScoringSettings { maxGapDays: number; minCoverage: number; minGapN: number; tripGapDays: number; }
export const DEFAULT_SCORING: ScoringSettings = { maxGapDays: 10, minCoverage: 0.9, minGapN: 8, tripGapDays: 21 };
export function normalizeScoring(raw: any): ScoringSettings {
    const s: ScoringSettings = Object.assign({}, DEFAULT_SCORING);
    if (!raw || typeof raw !== 'object') return s;
    const num = (k: keyof ScoringSettings, lo: number, hi: number) => { const x = Number(raw[k]); if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '' && isFinite(x)) s[k] = Math.max(lo, Math.min(hi, x)); };
    num('maxGapDays', 1, 60); num('minCoverage', 0, 1); num('minGapN', 1, 100); num('tripGapDays', 1, 60);
    s.minGapN = Math.round(s.minGapN);
    return s;
}
// The score rows whose test is still in the FC history (`testTimes`, ms). A row is scored at its test's exact time; a test re-timed or deleted later
// (2026-12-05: the 17:19 test moved by 29 s after it was scored, and every model then had two scores for it) leaves its rows behind. Those rows are
// left out; they stay in the file. A row older than the first test in the history, or any row when there is no history at all, is kept: the history
// cannot say anything about it.
export function rowsWithTests<T extends { t: number }>(rows: T[], testTimes: number[]): T[] {
    if (!testTimes.length) return rows;
    const at = new Set(testTimes);
    let lo = Infinity;
    for (const t of testTimes) if (t < lo) lo = t;
    return rows.filter(r => at.has(r.t) || r.t < lo);
}
// Whether a gap of `days` is a trip under the scoring settings.
export function isTripGap(days: number, s: ScoringSettings): boolean {
    return days > s.maxGapDays && days <= s.tripGapDays;
}
// A trip pair as the scoreboard lists it: from the reading before the trip to the test after it.
export interface TripPair { t1: number; t: number; days: number; f1: number; test: number; proj: number; miss: number; flags?: ScoreFlag[]; }
// The trip view of a variant's pairs: those whose gap is a trip, each listed (with any flag other than longGap, which every trip has), and the figures
// over the unflagged ones: n, mean absolute miss, bias and the worst miss with its sign (miss = test - projection: negative, the pool came back lower
// than projected, the side that matters for never-below-6). A trip pair with another flag (thin inputs, implausible, the plain fallback) is listed
// but not counted.
export interface TripSummary { n: number; nAll: number; mae?: number; bias?: number; worst?: number; pairs: TripPair[]; }
export function tripSummary<T extends { t: number; t1?: number; days: number; f1: number; test: number; proj: number; miss: number }>(rows: T[], s: ScoringSettings, flagsOf: (r: T) => ScoreFlag[]): TripSummary {
    const trips = rows.filter(r => isTripGap(r.days, s)).sort((a, b) => a.t - b.t);
    const pairs: TripPair[] = trips.map(r => {
        const f = flagsOf(r).filter(x => x !== 'longGap');
        const p: TripPair = { t1: typeof r.t1 === 'number' ? r.t1 : r.t - r.days * DAY_MS, t: r.t, days: r.days, f1: r.f1, test: r.test, proj: r.proj, miss: r.miss };
        if (f.length) p.flags = f;
        return p;
    });
    const fair = pairs.filter(p => !p.flags);
    const out: TripSummary = { n: fair.length, nAll: pairs.length, pairs: pairs };
    if (fair.length) {
        out.mae = fair.reduce((a, p) => a + Math.abs(p.miss), 0) / fair.length;
        out.bias = fair.reduce((a, p) => a + p.miss, 0) / fair.length;
        out.worst = fair.reduce((w, p) => Math.abs(p.miss) > Math.abs(w) ? p.miss : w, 0);
    }
    return out;
}
// fallback: the model had too few intervals to fit (minIntervals) and scored the 14-day plain average under its name (2026-12-08: after the trip's
// 15-day gap twelve models scored as one).
export type ScoreFlag = 'longGap' | 'thinInputs' | 'implausible' | 'fallback';
// When each input's log begins in the rows: the first hour with generation, pump time and sun. An hour before an input's log began does not count
// against the coverage (a pair is thin when its logs have holes, not because a log is newer than the pair).
export interface InputStarts { gen?: number; pump?: number; sun?: number; }
export function inputStarts(rows: BenchHour[]): InputStarts {
    const s: InputStarts = {};
    for (const r of rows) {
        if (s.gen === undefined && r.genFrom !== 'none') s.gen = r.t;
        if (s.pump === undefined && typeof r.pumpSec === 'number') s.pump = r.t;
        if (s.sun === undefined && typeof r.sun === 'number') s.sun = r.t;
        if (s.gen !== undefined && s.pump !== undefined && s.sun !== undefined) break;
    }
    return s;
}
// The share of the hours that end in (t1, t2] with every input whose log had begun (a dark hour needs no sun). No hours: 0.
export function spanCoverage(rows: BenchHour[], t1: number, t2: number, starts: InputStarts): number {
    let n = 0, ok = 0;
    for (let i = firstRowAfter(rows, t1); i < rows.length && rows[i].t <= t2; i++) {
        const r = rows[i];
        n++;
        const gen = starts.gen === undefined || r.t < starts.gen || r.genFrom !== 'none';
        const pump = starts.pump === undefined || r.t < starts.pump || typeof r.pumpSec === 'number';
        const sun = starts.sun === undefined || r.t < starts.sun || typeof r.sun === 'number' || !(r.clear > 20);
        if (gen && pump && sun) ok++;
    }
    return n ? ok / n : 0;
}
// The flags of a scored pair: `gen` is the chlorine credited over the gap, `cov` its input coverage (either may be missing on older rows).
export function scoreFlags(r: { days: number; proj: number; f1: number; gen?: number; cov?: number; fallback?: boolean }, s: ScoringSettings): ScoreFlag[] {
    const f: ScoreFlag[] = [];
    if (r.days > s.maxGapDays) f.push('longGap');
    if (typeof r.cov === 'number' && r.cov < s.minCoverage) f.push('thinInputs');
    if (r.proj < 0 || (typeof r.gen === 'number' && r.proj > r.f1 + r.gen + 1e-6)) f.push('implausible');
    if (r.fallback) f.push('fallback');
    return f;
}

// The fields of a bench score row that syncLiveRows reads and writes (BenchScoreRow in AutoSwgBench.ts).
export interface LiveSyncRow { t: number; mode: string; replay?: boolean; test: number; proj: number; miss: number; days: number; f1: number; gen?: number; cov?: number; flags?: ScoreFlag[]; liveWas?: number; adj?: number; }
// Brings the live rows in line with SWG Assist's current projection at each test (the 'reading' points of AutoSwgProjection.ts). A live row mirrors
// that projection, and SWG Assist works its points out again when its count changes (the cycle count from the power log, 2026-11-16), so unlike the
// model rows, which keep the projection they made with the fit frozen then, a live row is updated: proj, miss and flags, and liveWas keeps the first
// projection. Returns how many rows changed; the rows are changed in place.
export function syncLiveRows(rows: LiveSyncRow[], points: { t: number; fc: number }[], scoring: ScoringSettings): number {
    const at = new Map<number, number>();
    for (const p of points) at.set(p.t, p.fc);
    let n = 0;
    for (const r of rows) {
        if (!r || r.mode !== 'live' || r.replay) continue;
        const p = at.get(r.t);
        if (typeof p !== 'number') continue;
        // a variant with dilution keeps what the water balance adds (adj)
        const fc = Math.round((p + (typeof r.adj === 'number' ? r.adj : 0)) * 100) / 100;
        if (Math.abs(fc - r.proj) < 0.005) continue;
        if (typeof r.liveWas !== 'number') r.liveWas = r.proj;
        r.proj = fc;
        r.miss = Math.round((r.test - fc) * 100) / 100;
        const f = scoreFlags(r, scoring);
        if (f.length) r.flags = f; else delete r.flags;
        n++;
    }
    return n;
}

export interface GapStats { label: string; n: number; flagged?: number; halfWidth90?: number; mae?: number; note?: string; }
export interface ScoreStats {
    n: number; mae?: number; bias?: number; halfWidth90?: number; p5?: number; p95?: number;
    byGap: GapStats[];
    nAll?: number;                                                              // with the flagged pairs
    excluded?: { longGap: number; thinInputs: number; implausible: number; fallback: number };   // a pair with two flags counts in both
}
export const GAP_BANDS: [string, number, number][] = [['under 2 d', 0, 2], ['2-4 d', 2, 4], ['4-7 d', 4, 7], ['7 d or more', 7, Infinity]];

// The summary of a set of misses (test minus projection): n, mean absolute miss, bias, the 90% half-width of |miss| (the "next test will read X to Y"
// band), the 5% and 95% points, and the same by gap length. With `flagsOf` the flagged pairs are left out and counted apart; a gap band shows its
// half-width and MAE only from `minGapN` pairs on.
export function scoreSummary<T extends { miss: number; days: number }>(all: T[], opts: { flagsOf?: (r: T) => ScoreFlag[]; minGapN?: number } = {}): ScoreStats {
    const flags = all.map(r => opts.flagsOf ? opts.flagsOf(r) : []);
    const rows = all.filter((r, k) => !flags[k].length);
    const m = rows.map(r => r.miss);
    const out: ScoreStats = { n: rows.length, byGap: [] };
    if (opts.flagsOf) {
        out.nAll = all.length;
        out.excluded = { longGap: 0, thinInputs: 0, implausible: 0, fallback: 0 };
        for (const f of flags) for (const x of f) out.excluded[x]++;
    }
    if (rows.length) {
        out.mae = m.reduce((s, x) => s + Math.abs(x), 0) / m.length;
        out.bias = m.reduce((s, x) => s + x, 0) / m.length;
        out.halfWidth90 = quantile(m.map(Math.abs), 0.9);
        out.p5 = quantile(m, 0.05); out.p95 = quantile(m, 0.95);
    }
    const minN = Math.max(1, opts.minGapN || 1);
    for (const [label, lo, hi] of GAP_BANDS) {
        const sel = rows.filter(r => r.days >= lo && r.days < hi);
        const g: GapStats = { label: label, n: sel.length };
        if (opts.flagsOf) g.flagged = all.filter((r, k) => flags[k].length && r.days >= lo && r.days < hi).length;
        if (sel.length >= minN) {
            g.halfWidth90 = quantile(sel.map(r => Math.abs(r.miss)), 0.9);
            g.mae = sel.reduce((s, r) => s + Math.abs(r.miss), 0) / sel.length;
        }
        else if (sel.length) g.note = `only ${sel.length} pair${sel.length === 1 ? '' : 's'}; the band needs ${minN}`;
        out.byGap.push(g);
    }
    return out;
}

// The paired difference in absolute miss of a variant against a reference on the same tests (negative: the variant misses less), its standard error,
// and the bootstrap share of resamples in which the variant is better (fixed seed).
export function pairedDifference(variant: number[], reference: number[], resamples: number = 2000, seed: number = 3): { n: number; meanDiff?: number; se?: number; pBetter?: number } {
    const n = Math.min(variant.length, reference.length);
    if (n < 2) return { n: n };
    const d: number[] = [];
    for (let k = 0; k < n; k++) d.push(Math.abs(variant[k]) - Math.abs(reference[k]));
    const mean = d.reduce((s, x) => s + x, 0) / n;
    const sd = Math.sqrt(d.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (n - 1));
    const rnd = seededRandom(seed);
    let better = 0;
    for (let b = 0; b < resamples; b++) {
        let s = 0;
        for (let k = 0; k < n; k++) s += d[Math.floor(rnd() * n)];
        if (s < 0) better++;
    }
    return { n: n, meanDiff: mean, se: sd / Math.sqrt(n), pBetter: better / resamples };
}
