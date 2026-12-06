// SWG Assist Model Bench: the pool's water level and what it does to concentrations (pure, no njsPC state, except the local water log at the end).
//
// The pool is followed as a volume, in inches of depth over its surface (the mean depth is gallons / area):
//   rain          adds fresh water: every concentration (FC, CYA, salt, TA, CH, borates) falls by depth / (depth + inches)
//   evaporation   takes water only: every concentration rises by depth / (depth - inches)
//   water added   (the local water log, a hose or a fill) adds fresh water like rain
//   water removed (the local water log, pumped out) takes water at the pool's concentration: the level falls, no concentration changes
//   spill         above spillInches over the normal level (the deck), the extra goes over the edge mixed: the level is held, no concentration changes
// So only rain, evaporation and added water change a concentration; removing water and spilling change the level, which is what a trip needs to know.
// Water removed and not logged leaves the level reading high (and spill early), but the concentrations stay right.
//
// Rain into the pool can be more than the gauge's (the deck or a roof draining into it): every hour's rain counts rainFactor times (1 unless set or
// fitted). A storm's extra runoff that the salt shows (AutoSwgBenchCya.ts setRunoff) is on top of that.
//
// Level readings (kind 'level' in the water log: inches above (+) or below (-) a mark you choose, such as a tile line) fit the two numbers the
// weather alone cannot (fitWaterFromLevels): between two readings the level changes by rainFactor x rain - evapScale x evaporation, net of the
// water logged added or removed. A dry stretch (under DRY_RAIN_IN of rain) gives evapScale; a wet one (WET_RAIN_IN or more) then gives rainFactor.
// With fitFromLevels on (the default) the fitted values are used in place of the entered ones once there are enough readings; until then the
// entered ones are. Only readings up to the moment a path is built for are used, so a replay sees what was known then.
//
// Evaporation: Smith, Lof and Jones (1994), measured on an outdoor pool, E = (0.089 + 0.0782 V)(Pw - Pa) / Y in kg/(m2 s), V the wind (m/s),
// Pw the vapour pressure at the water temperature, Pa the air's (kPa, from its temperature and humidity), Y = 2450 kJ/kg; times evapScale.

import * as fs from 'fs';
import * as path from 'path';
import { dataFile } from './host';

const HOUR_MS = 3600000, DAY_MS = 24 * HOUR_MS;
const GAL_PER_FT3 = 7.48052;

// The hour's inputs the balance reads (a BenchHour has them; `t` is the end of the hour).
export interface WaterHour { t: number; rain?: number; temp?: number; air?: number; rh?: number; wind?: number; }
// A water log entry. 'add' and 'remove' carry `inches` (above 0); 'level' carries `level`, the reading against your mark (inches, + above it).
// A level from the level sensor (see sensorLevelEvents) also has source 'sensor', its readings (n), their spread (inches) and the equipment
// signature they were taken in; noFit marks one too spread to fit from (it still resets the balance). Sensor levels are never in waterLog.json.
export interface WaterEvent {
    id?: string; t: number; kind: 'add' | 'remove' | 'level'; inches?: number; level?: number; note?: string;
    source?: 'sensor'; n?: number; spreadIn?: number; sig?: string; noFit?: boolean;
}
export interface WaterSettings {
    evapScale: number;          // times the evaporation formula (1; 0 turns evaporation off)
    rainFactor?: number;        // times the gauge's rain that reaches the pool (1; more when the deck or a roof drains into it)
    fitFromLevels?: boolean;    // use evapScale and rainFactor fitted from the level readings when there are enough (true)
    spillInches?: number;       // inches above the normal level where water goes over the edge (not set: the geometry's deck-to-water)
    skimmerTopIn?: number;      // the top of the skimmer opening against your level mark (inches, + above): above it the skimmer stops skimming
    // The level sensor (njsPC's source.level.daily: one scheduled reading a day against the same mark):
    useSensorLevels?: boolean;  // use its daily levels like level readings (true)
    sensorFitSpreadIn?: number; // a daily level whose readings spread more than this (inches) resets the balance but is not fitted from (0.25)
    sensorGateIn?: number;      // a daily level further than max(this, 3 x its spread) from the balance's level is dropped (1.5 inches)
    sensorFitMinDays?: number;  // in the fit, a sensor level is used only this many days after the level before it, when that one is a sensor
                                // level too, so a stretch is long enough to rise above the sensor's noise (2; 0 uses every day)
}
export const DEFAULT_WATER_SETTINGS: WaterSettings = { evapScale: 1, rainFactor: 1, fitFromLevels: true };
export const SENSOR_DEFAULTS = { useSensorLevels: true, sensorFitSpreadIn: 0.25, sensorGateIn: 1.5, sensorFitMinDays: 2 };
export const EVAP_SCALE_MAX = 3, RAIN_FACTOR_MIN = 0.5, RAIN_FACTOR_MAX = 3;
export function normalizeWaterSettings(raw: any): WaterSettings {
    const s: WaterSettings = { evapScale: DEFAULT_WATER_SETTINGS.evapScale, rainFactor: DEFAULT_WATER_SETTINGS.rainFactor, fitFromLevels: DEFAULT_WATER_SETTINGS.fitFromLevels };
    if (raw && raw.evapScale !== undefined && raw.evapScale !== null && raw.evapScale !== '' && isFinite(Number(raw.evapScale))) s.evapScale = Math.max(0, Math.min(EVAP_SCALE_MAX, Number(raw.evapScale)));
    if (raw && raw.rainFactor !== undefined && raw.rainFactor !== null && raw.rainFactor !== '' && isFinite(Number(raw.rainFactor))) s.rainFactor = Math.max(RAIN_FACTOR_MIN, Math.min(RAIN_FACTOR_MAX, Number(raw.rainFactor)));
    if (raw && typeof raw.fitFromLevels === 'boolean') s.fitFromLevels = raw.fitFromLevels;
    if (raw && raw.spillInches !== undefined && raw.spillInches !== null && raw.spillInches !== '' && isFinite(Number(raw.spillInches))) s.spillInches = Math.max(0, Math.min(36, Number(raw.spillInches)));
    if (raw && raw.skimmerTopIn !== undefined && raw.skimmerTopIn !== null && raw.skimmerTopIn !== '' && isFinite(Number(raw.skimmerTopIn))) s.skimmerTopIn = Math.max(-36, Math.min(36, Number(raw.skimmerTopIn)));
    const numIn = (v: any, lo: number, hi: number, def: number) => v !== undefined && v !== null && v !== '' && isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : def;
    s.useSensorLevels = raw && typeof raw.useSensorLevels === 'boolean' ? raw.useSensorLevels : SENSOR_DEFAULTS.useSensorLevels;
    s.sensorFitSpreadIn = numIn(raw && raw.sensorFitSpreadIn, 0, 5, SENSOR_DEFAULTS.sensorFitSpreadIn);
    s.sensorGateIn = numIn(raw && raw.sensorGateIn, 0.1, 36, SENSOR_DEFAULTS.sensorGateIn);
    s.sensorFitMinDays = numIn(raw && raw.sensorFitMinDays, 0, 14, SENSOR_DEFAULTS.sensorFitMinDays);
    return s;
}

// ---------------------------------------------------------------- the level sensor's daily levels

// One day from njsPC's source.level.daily: the scheduled reading against the mark (level), corrected to the reference pump and valve state
// when known (refLevel), in `units`, from n readings spread over spreadMm.
export interface SensorLevel { t: number; date?: string; level: number; refLevel?: number; units?: string; n?: number; spreadMm?: number; sig?: string; }
// The sensor's daily levels as 'level' entries: the corrected level when there is one, in inches; none on a day that has a level reading of
// your own (yours wins), none ahead of now, none outside +/-36 inches. `day` gives a moment's local date.
export function sensorLevelEvents(sensor: SensorLevel[], own: WaterEvent[], s: WaterSettings, now: number, day: (t: number) => string): WaterEvent[] {
    if (s.useSensorLevels === false || !Array.isArray(sensor)) return [];
    const ownDays = new Set(own.filter(e => e && e.kind === 'level').map(e => day(e.t)));
    const fitSpread = typeof s.sensorFitSpreadIn === 'number' ? s.sensorFitSpreadIn : SENSOR_DEFAULTS.sensorFitSpreadIn;
    const out: WaterEvent[] = [];
    for (const x of sensor) {
        if (!x || !isFinite(x.t) || x.t > now + WATER_FUTURE_MS || ownDays.has(day(x.t))) continue;
        const per = x.units === 'mm' ? 1 / 25.4 : 1;
        const v = typeof x.refLevel === 'number' && isFinite(x.refLevel) ? x.refLevel : x.level;
        if (typeof v !== 'number' || !isFinite(v) || Math.abs(v * per) > 36) continue;
        const e: WaterEvent = { id: `sensor-${x.t}`, t: x.t, kind: 'level', level: Math.round(v * per * 100) / 100, source: 'sensor' };
        if (typeof x.n === 'number') e.n = x.n;
        if (typeof x.spreadMm === 'number' && isFinite(x.spreadMm)) { e.spreadIn = Math.round(x.spreadMm / 25.4 * 100) / 100; if (e.spreadIn > fitSpread) e.noFit = true; }
        if (typeof x.sig === 'string') e.sig = x.sig;
        out.push(e);
    }
    return out.sort((a, b) => a.t - b.t);
}
// The water log with the sensor's levels checked against the balance: a sensor level further than max(sensorGateIn, 3 x its spread) from the
// level the balance had reached just before it is held back (a misread echo, a splash). The next sensor level settles it: if that one also
// misses the balance but agrees with the held one (within the same margin, after the balance's own change between the two), the water really
// moved without a log entry (a backwash, a splash-out, a leak, a forgotten entry) and the second level is taken and resets the balance; the
// held one stays dropped. Otherwise the held one was a misread. So one bad day is dropped, and a real step is followed from its second day.
// Run once with the entered settings, before the fit, so a level's fate depends only on what came before it and not on the fit. With the
// entered rain factor the balance runs a little low after a big storm (about 0.2 in per inch of rain over a fitted factor of 1.2): well inside
// the margin. Until a first level reading anchors the balance to the mark, a sensor level is taken as is.
export function gateSensorLevels(rows: WaterHour[], depth: number, s: WaterSettings, events: WaterEvent[], opts: { waterTempAt?: (t: number) => number | undefined; spillInches?: number } = {}):
    { events: WaterEvent[]; dropped: { t: number; level: number; predicted: number }[] } {
    const dropped: { t: number; level: number; predicted: number }[] = [];
    if (!events.some(e => e && e.source === 'sensor') || !(depth > 0)) return { events: events, dropped: dropped };
    const gate = typeof s.sensorGateIn === 'number' ? s.sensorGateIn : SENSOR_DEFAULTS.sensorGateIn;
    const margin = (...es: WaterEvent[]) => Math.max(gate, ...es.map(e => 3 * (e.spreadIn || 0)));
    const out = new Set<WaterEvent>();
    let held: { e: WaterEvent; predicted: number } | undefined;
    waterBalance(rows, depth, s, events, Object.assign({}, opts, {
        acceptLevel: (e: WaterEvent, predicted: number, anchored: boolean) => {
            if (e.source !== 'sensor') { held = undefined; return true; }      // a reading of yours settles it
            if (!anchored || Math.abs((e.level as number) - predicted) <= margin(e)) { held = undefined; return true; }
            // what the held level would read now: it plus the balance's change since then
            if (held && Math.abs((e.level as number) - ((held.e.level as number) + predicted - held.predicted)) <= margin(e, held.e)) { held = undefined; return true; }
            held = { e: e, predicted: predicted };
            out.add(e); dropped.push({ t: e.t, level: e.level as number, predicted: Math.round(predicted * 100) / 100 });
            return false;
        }
    }));
    return { events: out.size ? events.filter(e => !out.has(e)) : events, dropped: dropped };
}

// The pool's mean depth in inches from its gallons and surface area (ft2).
export function meanDepthInches(gallons: number, areaFt2: number): number {
    return gallons > 0 && areaFt2 > 0 ? gallons / GAL_PER_FT3 / areaFt2 * 12 : 0;
}

function satKpa(c: number): number { return 0.6108 * Math.exp(17.27 * c / (c + 237.3)); }
const f2c = (f: number) => (f - 32) * 5 / 9;
// Inches of water an hour evaporates (never negative). waterF the water temperature, airF and rh the air's, windMph the wind.
export function evaporationInPerHour(waterF: number, airF: number, rh: number, windMph: number = 0): number {
    if (![waterF, airF, rh].every(x => typeof x === 'number' && isFinite(x))) return 0;
    const pw = satKpa(f2c(waterF)), pa = Math.max(0, Math.min(100, rh)) / 100 * satKpa(f2c(airF));
    const v = Math.max(0, isFinite(windMph) ? windMph : 0) * 0.44704;
    const kgM2s = (0.089 + 0.0782 * v) * Math.max(0, pw - pa) / 2450;
    return kgM2s * 3600 / 25.4;      // 1 kg/m2 is 1 mm
}

export interface WaterBalance {
    depth: number;                 // the mean depth (inches) the shares are taken on
    t: number[];                   // each row's end
    level: Float64Array;           // inches above (+) or below (-) at each row's end: against the level at the first row until the first level
                                   // reading, then against the reading's mark (reset to each reading as it passes)
    anchoredAt?: number;           // the last level reading the level was reset to (undefined: none, the level is against the first row)
    anchoredBy?: 'reading' | 'sensor';   // whether that was a level reading of yours or the level sensor's daily level
    logConc: Float64Array;         // the log of the concentration factor from the first row's start to each row's end (cumulative)
    evap: Float64Array;            // inches evaporated in the row
    rain: Float64Array;            // inches of rain that reached the pool in the row (the gauge's times rainFactor and a storm's runoff)
    spilled: Float64Array;         // inches spilled in the row
    events: WaterEvent[];          // the water log entries applied
}

// The balance over `rows` (oldest first). Each row's rain counts rainFactor times, and `rainMult(i)` scales it further (a storm's runoff, see
// Dilution.setRunoff). `waterTempAt` is the water temperature for a row that has none (PoolMath's tests); without either the air temperature plus 2 F
// is used. A level reading in `events` resets the level to the reading (against the mark you chose), so the level does not drift over the months
// from unlogged water and rain-factor changes; it changes no concentration. The mark counts as the normal level, the one the deck distance
// (spillInches) is measured from.
// `acceptLevel`, when given, is asked before each level reading resets the level (with the level reached and whether a reading already anchored
// it); a reading it refuses is skipped (see gateSensorLevels).
export function waterBalance(rows: WaterHour[], depth: number, s: WaterSettings, events: WaterEvent[] = [], opts: { rainMult?: (i: number) => number; waterTempAt?: (t: number) => number | undefined; spillInches?: number; startLevel?: number; acceptLevel?: (e: WaterEvent, predicted: number, anchored: boolean) => boolean } = {}): WaterBalance {
    const n = rows.length;
    const out: WaterBalance = { depth: depth, t: rows.map(r => r.t), level: new Float64Array(n), logConc: new Float64Array(n), evap: new Float64Array(n), rain: new Float64Array(n), spilled: new Float64Array(n), events: [] };
    if (!(depth > 0)) return out;
    const spill = typeof s.spillInches === 'number' ? s.spillInches : (typeof opts.spillInches === 'number' ? opts.spillInches : Infinity);
    const rf = typeof s.rainFactor === 'number' && s.rainFactor > 0 ? s.rainFactor : 1;
    const evs = events.filter(e => e && isFinite(e.t) && (((e.kind === 'add' || e.kind === 'remove') && (e.inches as number) > 0) || (e.kind === 'level' && typeof e.level === 'number' && isFinite(e.level))))
        .sort((a, b) => a.t - b.t);
    let ei = 0, level = opts.startLevel || 0, lc = 0, lastWater: number | undefined;
    while (ei < evs.length && n && evs[ei].t <= rows[0].t - HOUR_MS) ei++;
    for (let i = 0; i < n; i++) {
        const r = rows[i];
        const vol = () => Math.max(depth * 0.5, depth + level);
        // evaporation over the hour
        let wt = typeof r.temp === 'number' && isFinite(r.temp) ? r.temp : (opts.waterTempAt ? opts.waterTempAt(r.t) : undefined);
        if (typeof wt === 'number') lastWater = wt; else if (typeof lastWater === 'number' && i > 0 && r.t - rows[i - 1].t <= 3 * DAY_MS) wt = lastWater;
        if (typeof wt !== 'number' && typeof r.air === 'number') wt = r.air + 2;
        const e = s.evapScale > 0 && typeof wt === 'number' && typeof r.air === 'number' && typeof r.rh === 'number' ? s.evapScale * evaporationInPerHour(wt, r.air, r.rh, r.wind) : 0;
        const rain = typeof r.rain === 'number' && r.rain > 0 ? r.rain * rf * (opts.rainMult ? opts.rainMult(i) : 1) : 0;
        const v0 = vol();
        const v1 = Math.max(depth * 0.5, v0 + rain - e);
        lc += Math.log(v0 / v1);
        level += rain - e;
        out.evap[i] = e;
        out.rain[i] = rain;
        // the water log in this hour
        while (ei < evs.length && evs[ei].t <= r.t) {
            const x = evs[ei++];
            if (x.kind === 'level') {
                if (opts.acceptLevel && !opts.acceptLevel(x, level, typeof out.anchoredAt === 'number')) continue;
                level = x.level as number; out.anchoredAt = x.t; out.anchoredBy = x.source === 'sensor' ? 'sensor' : 'reading'; continue;
            }
            if (x.kind === 'add') { const a = vol(); lc += Math.log(a / (a + (x.inches as number))); level += x.inches as number; }
            else level -= x.inches as number;
            out.events.push(x);
        }
        if (level > spill) { out.spilled[i] = level - spill; level = spill; }
        out.level[i] = level; out.logConc[i] = lc;
    }
    return out;
}

// The concentration factor of the balance between two moments (1 outside its rows).
export function balanceFactor(b: WaterBalance, t1: number, t2: number): number {
    if (!(t2 > t1) || !b.t.length) return 1;
    const idx = (t: number) => { let lo = 0, hi = b.t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (b.t[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };
    const a = idx(t1), c = idx(t2);
    const la = a >= 0 ? b.logConc[a] : 0, lb = c >= 0 ? b.logConc[c] : 0;
    return Math.exp(lb - la);
}

// The factor of one hour (the row ending at t) from a forecast: rain in, evaporation out, at `depth` inches (no water log, no spill: those do not
// change a concentration).
export function hourFactor(depth: number, rain: number, evap: number): number {
    if (!(depth > 0)) return 1;
    return depth / Math.max(depth * 0.5, depth + Math.max(0, rain) - Math.max(0, evap));
}

// ---------------------------------------------------------------- fitting evaporation and rain from level readings

export const DRY_RAIN_IN = 0.1;        // a stretch with less rain than this is dry: it fits evapScale
export const WET_RAIN_IN = 0.5;        // a stretch with this much rain or more is wet: it fits rainFactor
export const FIT_MIN_EVAP_IN = 0.3;    // evapScale needs dry stretches whose formula evaporation adds up to this
export const FIT_MIN_RAIN_IN = 0.75;   // rainFactor needs wet stretches whose rain adds up to this
const PAIR_MIN_MS = 12 * HOUR_MS, PAIR_MAX_MS = 30 * DAY_MS;

// The rain (the gauge's) and evaporation (the formula at evapScale 1) of each row, cumulative, for the stretches between level readings. Built once
// for a set of rows: waterBalance with rainFactor 1, no runoff, no water log and no spill.
export interface WaterCalibration { t: number[]; cumRain: Float64Array; cumEvap: Float64Array; }
export function waterCalibration(rows: WaterHour[], depth: number, waterTempAt?: (t: number) => number | undefined): WaterCalibration {
    const b = waterBalance(rows, depth > 0 ? depth : 1, { evapScale: 1, rainFactor: 1 }, [], { waterTempAt: waterTempAt, spillInches: Infinity });
    const n = b.t.length, cumRain = new Float64Array(n), cumEvap = new Float64Array(n);
    let r = 0, e = 0;
    for (let i = 0; i < n; i++) { r += b.rain[i]; e += b.evap[i]; cumRain[i] = r; cumEvap[i] = e; }
    return { t: b.t, cumRain: cumRain, cumEvap: cumEvap };
}
// One stretch between two level readings: the level change net of the water logged added or removed, and the rain and formula evaporation in it.
export interface LevelPair { t1: number; t2: number; change: number; net: number; rain: number; evap: number; kind: 'dry' | 'wet' | 'mixed'; }
export interface WaterFit {
    evapScale?: number;         // fitted (undefined: not enough dry stretches)
    rainFactor?: number;        // fitted (undefined: not enough wet stretches)
    dry: number; wet: number;   // stretches used
    pairs: LevelPair[];         // every stretch between consecutive readings the rows cover
}
// The fit from the level readings in `events` up to asOf. `entered` is used for evaporation in the wet stretches when no evapScale could be fitted.
export function fitWaterFromLevels(cal: WaterCalibration, events: WaterEvent[], asOf: number, entered: WaterSettings): WaterFit {
    const out: WaterFit = { dry: 0, wet: 0, pairs: [] };
    const n = cal.t.length;
    if (!n) return out;
    const idx = (t: number) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (cal.t[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };
    const sum = (a: Float64Array, t1: number, t2: number) => { const i = idx(t1), j = idx(t2); return (j >= 0 ? a[j] : 0) - (i >= 0 ? a[i] : 0); };
    const known = events.filter(e => e && e.t <= asOf);
    // A sensor level too spread to trust is not fitted from. A stretch with a sensor level at either end must be sensorFitMinDays long (a day's
    // evaporation is close to the sensor's noise): a sensor level that close to the level before it is skipped, and a reading of yours that
    // close after a sensor level takes its place. Readings of yours are never skipped.
    const minGap = (typeof entered.sensorFitMinDays === 'number' ? entered.sensorFitMinDays : SENSOR_DEFAULTS.sensorFitMinDays) * DAY_MS;
    const levels: WaterEvent[] = [];
    for (const e of known.filter(e => e.kind === 'level' && typeof e.level === 'number' && isFinite(e.level) && !e.noFit).sort((a, b) => a.t - b.t)) {
        const prev = levels[levels.length - 1];
        if (prev && e.t - prev.t < minGap && (e.source === 'sensor' || prev.source === 'sensor')) {
            if (e.source === 'sensor') continue;
            levels[levels.length - 1] = e;
            continue;
        }
        levels.push(e);
    }
    const first = cal.t[0] - HOUR_MS, last = cal.t[n - 1];
    for (let i = 1; i < levels.length; i++) {
        const a = levels[i - 1], b = levels[i];
        if (b.t - a.t < PAIR_MIN_MS || b.t - a.t > PAIR_MAX_MS || a.t < first || b.t > last) continue;
        let logged = 0;
        for (const e of known) if (e.t > a.t && e.t <= b.t && e.inches > 0) logged += e.kind === 'add' ? e.inches : e.kind === 'remove' ? -e.inches : 0;
        const change = b.level - a.level, net = change - logged;
        const rain = sum(cal.cumRain, a.t, b.t), evap = sum(cal.cumEvap, a.t, b.t);
        out.pairs.push({ t1: a.t, t2: b.t, change: change, net: net, rain: rain, evap: evap, kind: rain < DRY_RAIN_IN ? 'dry' : rain >= WET_RAIN_IN ? 'wet' : 'mixed' });
    }
    // evapScale: the level fell by evapScale x the formula's evaporation (less the little rain, at the entered rain factor)
    const rf0 = typeof entered.rainFactor === 'number' ? entered.rainFactor : 1;
    const dry = out.pairs.filter(p => p.kind === 'dry' && p.evap > 0);
    const dryEvap = dry.reduce((x, p) => x + p.evap, 0);
    if (dry.length && dryEvap >= FIT_MIN_EVAP_IN) {
        const lost = dry.reduce((x, p) => x + (rf0 * p.rain - p.net), 0);
        out.evapScale = Math.max(0, Math.min(EVAP_SCALE_MAX, lost / dryEvap));
        out.dry = dry.length;
    }
    // rainFactor: the level rose by rainFactor x rain less the evaporation at the evapScale in force
    const es = typeof out.evapScale === 'number' ? out.evapScale : entered.evapScale;
    const wet = out.pairs.filter(p => p.kind === 'wet');
    const wetRain = wet.reduce((x, p) => x + p.rain, 0);
    if (wet.length && wetRain >= FIT_MIN_RAIN_IN) {
        const gained = wet.reduce((x, p) => x + (p.net + es * p.evap), 0);
        out.rainFactor = Math.max(RAIN_FACTOR_MIN, Math.min(RAIN_FACTOR_MAX, gained / wetRain));
        out.wet = wet.length;
    }
    return out;
}
// The settings in force: the entered ones, with the fitted values in their place when fitFromLevels is on and they could be fitted.
export function effectiveWaterSettings(entered: WaterSettings, fit?: WaterFit): WaterSettings {
    const s: WaterSettings = Object.assign({}, entered);
    if (typeof s.rainFactor !== 'number') s.rainFactor = 1;
    if (fit && entered.fitFromLevels !== false) {
        if (typeof fit.evapScale === 'number') s.evapScale = fit.evapScale;
        if (typeof fit.rainFactor === 'number') s.rainFactor = fit.rainFactor;
    }
    return s;
}

// ---------------------------------------------------------------- the local water log (until PoolMath can log water changes)

const LOG_FILE = 'waterLog.json';
export const WATER_FUTURE_MS = 10 * 60000;   // a new entry may be at most this far ahead of now (clocks a little apart)
function logPath(): string { return dataFile(LOG_FILE); }
export function normalizeWaterEvent(raw: any): WaterEvent | undefined {
    if (!raw) return undefined;
    const t = typeof raw.t === 'number' ? raw.t : new Date(raw.t).getTime();
    const kind = raw.kind === 'add' || raw.kind === 'remove' || raw.kind === 'level' ? raw.kind : undefined;
    if (!kind || !isFinite(t)) return undefined;
    let e: WaterEvent;
    if (kind === 'level') {
        // the reading against your mark: + above it, - below; a number is needed (0 is a reading too)
        if (raw.level === undefined || raw.level === null || raw.level === '') return undefined;
        const level = Number(raw.level);
        if (!isFinite(level) || Math.abs(level) > 36) return undefined;
        e = { t: t, kind: kind, level: Math.round(level * 100) / 100 };
    }
    else {
        const inches = Number(raw.inches);
        if (!(inches > 0) || inches > 60) return undefined;
        e = { t: t, kind: kind, inches: Math.round(inches * 100) / 100 };
    }
    if (typeof raw.note === 'string' && raw.note.trim()) e.note = raw.note.trim().slice(0, 200);
    e.id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : `w${t.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
    return e;
}
export class WaterLog {
    private cache: WaterEvent[] | undefined;
    public list(): WaterEvent[] {
        if (this.cache) return this.cache.slice();
        let out: WaterEvent[] = [];
        try { const raw = JSON.parse(fs.readFileSync(logPath(), 'utf8')); if (Array.isArray(raw)) out = raw.map(normalizeWaterEvent).filter(e => !!e); }
        catch (err) { /* none yet */ }
        this.cache = out.sort((a, b) => a.t - b.t);
        return this.cache.slice();
    }
    private write(list: WaterEvent[]) {
        const file = logPath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(list, null, 2), 'utf8');
        fs.renameSync(`${file}.tmp`, file);
        this.cache = list.slice().sort((a, b) => a.t - b.t);
    }
    // Adds an entry ({ t, kind 'add' | 'remove', inches, note } or { t, kind 'level', level, note }); returns it, or undefined when it is not
    // valid. An entry more than WATER_FUTURE_MS ahead of now is refused: it is a slip (PM for AM, the wrong day), and the balance would ignore it
    // until then (2026-12-06: a level reading went in for 10 PM at 10:45 AM).
    public add(raw: any, now: number = Date.now()): WaterEvent | undefined {
        const e = normalizeWaterEvent(Object.assign({}, raw, { id: undefined }));
        if (!e || e.t > now + WATER_FUTURE_MS) return undefined;
        this.write(this.list().concat([e]));
        return e;
    }
    public remove(id: string): boolean {
        const list = this.list();
        const next = list.filter(e => e.id !== id);
        if (next.length === list.length) return false;
        this.write(next);
        return true;
    }
}
export const waterLog = new WaterLog();
