// SWG Assist Model Bench: the model's parameters, read-only, for sanity checks (upstream-drafts/pool-assist-plugin-design.md section 9). Each is
// { value, unit, source, n?, spread?, note? }: source 'entered' (a setting), 'measured' (from the logs as they are) or 'fitted' (a model's fit).
//
// Apparent volume: the pool's volume as its own chemistry shows it, against the gallons entered (PoolMath's). Each logged salt addition is the
// cleanest such test: the cell's salt median over the 3 days before against the median 2 to 6 days after (mixed, the cell's reading settled), the
// water before taken through the water balance between (rain and evaporation), so
//     apparent gallons = pounds x 119826 / (after - before x factor)          (119826 = mg per lb / L per gal)
// An addition with another addition, an hour of missing salt or a rise under SALT_MIN_RISE ppm in its window is left out. Stabilizer additions
// give the same from the CYA tests (rounded to 5 or 10 ppm, so much rougher). Shown only: nothing here is fed back into the models.
import type { WaterBalance, WaterFit, WaterSettings } from './AutoSwgBenchWater';
import { balanceFactor, meanDepthInches } from './AutoSwgBenchWater';
import { CyaAddition, Dilution, polygonArea, defaultRainK } from './AutoSwgBenchCya';
import { BenchHour, DAY_MS, poundsToPpm } from './AutoSwgBenchModel';

export interface Param { value: number | string | undefined; unit?: string; source: 'entered' | 'measured' | 'fitted'; n?: number; spread?: number; note?: string; detail?: any[]; }
export const SALT_MIN_RISE = 150;            // ppm: smaller rises are within the cell's salt reading's own wander
export const MG_PER_LB_PER_L_PER_GAL = 119826;
const STAB_MIN_RISE = 10;                    // ppm CYA: a test step

const round = (x: number, d: number = 2) => { const m = Math.pow(10, d); return Math.round(x * m) / m; };
function median(v: number[]): number | undefined {
    if (!v.length) return undefined;
    const s = v.slice().sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
// half the spread of the middle of the values (the 25th to 75th percentile), as a plain measure of how much they disagree
function iqrHalf(v: number[]): number | undefined {
    if (v.length < 3) return undefined;
    const s = v.slice().sort((a, b) => a - b), q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
    return (q(0.75) - q(0.25)) / 2;
}

export interface SaltAdditionIn { t: number; pounds: number; }
// The apparent volume from each salt addition (see the top).
export function apparentVolumeFromSalt(rows: BenchHour[], adds: SaltAdditionIn[], bal: WaterBalance | undefined, now: number): { t: number; pounds: number; before?: number; after?: number; factor?: number; rise?: number; gallons?: number; skipped?: string }[] {
    const dil = new Dilution(rows, []);
    const out: any[] = [];
    const sorted = adds.slice().sort((a, b) => a.t - b.t);
    for (const a of sorted) {
        const o: any = { t: a.t, pounds: a.pounds };
        out.push(o);
        if (a.t + 6 * DAY_MS > now) { o.skipped = 'too recent (the reading settles 2 to 6 days after)'; continue; }
        if (sorted.some(b => b !== a && b.t > a.t - 3 * DAY_MS && b.t < a.t + 6 * DAY_MS)) { o.skipped = 'another addition in its window'; continue; }
        const before = dil.saltMedian(a.t - 3 * DAY_MS, a.t), after = dil.saltMedian(a.t + 2 * DAY_MS, a.t + 6 * DAY_MS);
        if (!(before > 0) || !(after > 0)) { o.skipped = 'no salt readings around it'; continue; }
        const f = bal ? balanceFactor(bal, a.t - 1.5 * DAY_MS, a.t + 4 * DAY_MS) : 1;
        const rise = after - before * f;
        o.before = Math.round(before); o.after = Math.round(after); o.factor = round(f, 4); o.rise = Math.round(rise);
        if (!(rise >= SALT_MIN_RISE)) { o.skipped = `a rise under ${SALT_MIN_RISE} ppm`; continue; }
        o.gallons = Math.round(a.pounds * MG_PER_LB_PER_L_PER_GAL / rise);
    }
    return out;
}

export interface CyaTestIn { t: number; ppm: number; }
// The apparent volume from each stabilizer addition: the last CYA test in the 14 days before against the first 3 to 21 days after, the water
// before through the water balance. Rough (tests are in steps of 5 or 10 ppm).
export function apparentVolumeFromStabilizer(adds: (CyaAddition & { grams?: number })[], tests: CyaTestIn[], bal: WaterBalance | undefined): { t: number; grams?: number; before?: number; after?: number; rise?: number; gallons?: number; skipped?: string }[] {
    const out: any[] = [];
    const ts = tests.slice().sort((a, b) => a.t - b.t);
    for (const a of adds.slice().sort((x, y) => x.t - y.t)) {
        const o: any = { t: a.t, grams: a.grams };
        out.push(o);
        if (!(a.grams > 0)) { o.skipped = 'no amount'; continue; }
        const b = ts.filter(x => x.t <= a.t && x.t >= a.t - 14 * DAY_MS).pop();
        const c = ts.find(x => x.t >= a.t + 3 * DAY_MS && x.t <= a.t + 21 * DAY_MS);
        if (!b || !c) { o.skipped = 'no CYA tests around it'; continue; }
        if (adds.some(x => x !== a && x.t > b.t && x.t < c.t)) { o.skipped = 'another addition between its tests'; continue; }
        const f = bal ? balanceFactor(bal, b.t, c.t) : 1;
        const rise = c.ppm - b.ppm * f;
        o.before = b.ppm; o.after = c.ppm; o.rise = round(rise, 1);
        if (!(rise >= STAB_MIN_RISE)) { o.skipped = `a rise under ${STAB_MIN_RISE} ppm`; continue; }
        o.gallons = Math.round(a.grams * 1000 / (3.785411784 * rise));
    }
    return out;
}

// The salt test (PoolMath) against the cell's reading of the same day: test minus cell, each pair.
export function saltOffsets(tests: { t: number; v: number }[], rows: BenchHour[]): number[] {
    const dil = new Dilution(rows, []);
    const out: number[] = [];
    for (const x of tests) {
        const cell = dil.saltMedian(x.t - DAY_MS / 2, x.t + DAY_MS / 2);
        if (cell > 0 && x.v > 0) out.push(x.v - cell);
    }
    return out;
}

export interface ParamsIn {
    now: number; gallonsEntered: number; poolMathGallons: number; outline: [number, number][]; deckToWaterIn: number;
    rows: BenchHour[]; saltAdds: SaltAdditionIn[]; stabAdds: (CyaAddition & { grams?: number })[]; cyaTests: CyaTestIn[]; saltTests: { t: number; v: number }[];
    water: WaterBalance | undefined; rainK: number; evapScale: number; factor7?: number; factor30?: number; waterInUse?: WaterSettings; waterFit?: WaterFit;
    cellLbsPerDay: number; mainFit?: { id: string; v: number; t: number; fit: any }; phFits: any[]; acidStrengths: number[];
}
export function modelParameters(p: ParamsIn): { at: string; params: { [k: string]: Param } } {
    const area = polygonArea(p.outline);
    const depth = meanDepthInches(p.gallonsEntered, area);
    const salt = apparentVolumeFromSalt(p.rows, p.saltAdds, p.water, p.now);
    const stab = apparentVolumeFromStabilizer(p.stabAdds, p.cyaTests, p.water);
    const saltG = salt.filter(x => typeof x.gallons === 'number').map(x => x.gallons);
    const stabG = stab.filter(x => typeof x.gallons === 'number').map(x => x.gallons);
    const offs = saltOffsets(p.saltTests, p.rows);
    const vol = median(saltG);
    const params: { [k: string]: Param } = {
        gallons: { value: p.gallonsEntered || undefined, unit: 'gal', source: 'entered', note: 'SWG Assist (PoolMath) volume' },
        poolMathGallons: { value: p.poolMathGallons || undefined, unit: 'gal', source: 'entered' },
        apparentVolumeSalt: {
            value: vol, unit: 'gal', source: 'measured', n: saltG.length, spread: iqrHalf(saltG),
            note: vol && p.gallonsEntered ? `${round(vol / p.gallonsEntered, 2)} x the entered gallons; from the cell's salt before and after each salt addition` : 'needs a salt addition with salt readings 3 days before and 2 to 6 days after',
            detail: salt.map(x => Object.assign({}, x, { t: new Date(x.t).toISOString() }))
        },
        apparentVolumeStabilizer: {
            value: median(stabG), unit: 'gal', source: 'measured', n: stabG.length, spread: iqrHalf(stabG),
            note: 'rough: CYA tests are in steps of 5 or 10 ppm', detail: stab.map(x => Object.assign({}, x, { t: new Date(x.t).toISOString() }))
        },
        area: { value: round(area, 1), unit: 'ft2', source: 'entered', note: 'the bench outline' },
        meanDepth: { value: round(depth, 1), unit: 'in', source: 'measured', note: 'entered gallons over the outline area' },
        spillMargin: { value: p.deckToWaterIn, unit: 'in', source: 'entered', note: 'the water rises this far before it spills (the deck to the water)' },
        rainKPhysical: { value: round(defaultRainK(area, p.gallonsEntered) * 100, 2), unit: '%/in', source: 'measured', note: 'one inch of rain over the outline, against the entered gallons' },
        rainKInUse: { value: round(p.rainK * 100, 2), unit: '%/in', source: 'fitted', note: 'what the CYA path uses (the settings, else physical; a storm may count up to 2x when the salt shows runoff)' },
        evapScale: (() => {
            const f = p.waterFit, used = p.waterInUse && p.waterInUse.evapScale;
            const fitted = f && typeof f.evapScale === 'number' && typeof used === 'number' && used === f.evapScale;
            return fitted ? { value: round(used, 2), source: 'fitted' as const, n: f.dry, note: `times the evaporation formula (Smith, Lof and Jones 1994), fitted from ${f.dry} dry stretch${f.dry === 1 ? '' : 'es'} between level readings (entered ${p.evapScale})` }
                : { value: p.evapScale, source: 'entered' as const, note: 'times the evaporation formula (Smith, Lof and Jones 1994); log level readings over a few dry days to fit it' };
        })(),
        rainFactor: (() => {
            const f = p.waterFit, used = p.waterInUse && typeof p.waterInUse.rainFactor === 'number' ? p.waterInUse.rainFactor : 1;
            const fitted = f && typeof f.rainFactor === 'number' && used === f.rainFactor;
            return fitted ? { value: round(used, 2), unit: 'x gauge', source: 'fitted' as const, n: f.wet, note: `the rain reaching the pool for each inch at the gauge (the deck or a roof draining in), fitted from ${f.wet} wet stretch${f.wet === 1 ? '' : 'es'} between level readings` }
                : { value: round(used, 2), unit: 'x gauge', source: 'entered' as const, note: 'the rain reaching the pool for each inch at the gauge; log level readings before and after rain to fit it' };
        })(),
        concentration7d: { value: typeof p.factor7 === 'number' ? round(p.factor7, 4) : undefined, source: 'measured', note: 'the share of the water of 7 days ago still in the pool (rain, evaporation, the water log)' },
        concentration30d: { value: typeof p.factor30 === 'number' ? round(p.factor30, 4) : undefined, source: 'measured' },
        cellPpmPerHour: { value: round(poundsToPpm(p.cellLbsPerDay / 24, p.gallonsEntered), 3), unit: 'ppm/h at 100%', source: 'entered', note: `${p.cellLbsPerDay} lb/day rated, over the entered gallons` },
        saltSensorOffset: { value: offs.length ? Math.round(median(offs)) : undefined, unit: 'ppm', source: 'measured', n: offs.length, spread: iqrHalf(offs), note: 'salt test minus the cell\'s reading the same day' },
        acidStrength: { value: p.acidStrengths.length ? round(median(p.acidStrengths), 1) : undefined, unit: '%', source: 'fitted', n: p.acidStrengths.length, spread: iqrHalf(p.acidStrengths), note: 'the muriatic strength that explains each dose (pH before and after)' }
    };
    if (p.mainFit && p.mainFit.fit) {
        const f = p.mainFit.fit;
        params.burnMain = {
            value: `${p.mainFit.id} v${p.mainFit.v}`, source: 'fitted', n: f.n,
            note: `fitted ${new Date(p.mainFit.t).toISOString()}: a ${round(f.a, 4)} (sun term), b ${round(f.b, 3)} ppm/day (steady)${typeof f.c === 'number' ? `, c ${round(f.c, 3)} (temperature)` : ''}${typeof f.b2 === 'number' ? `, b2 ${round(f.b2, 3)} (rain wash)` : ''}${f.fallback ? `, fell back to ${f.fallback}` : ''}`
        };
    }
    for (const f of p.phFits || []) {
        if (!f) continue;
        params[`ph_${f.id}`] = { value: typeof f.r === 'number' ? round(f.r, 3) : undefined, unit: 'r per clock day', source: 'fitted', n: f.n, note: `pH ${f.id}: c ${typeof f.c === 'number' ? round(f.c, 2) : '-'}${typeof f.rmse === 'number' ? `, rmse ${round(f.rmse, 3)}` : ''}${f.prior ? ' (the prior: too few pairs)' : ''}` };
    }
    return { at: new Date(p.now).toISOString(), params: params };
}
