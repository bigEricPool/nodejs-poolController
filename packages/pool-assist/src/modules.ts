// The plugin's modules in the capability registry (upstream-drafts/pool-assist-plugin-design.md section 14). One bundle for now (option 1), but
// each module is declared as if it were its own plugin (option 2 later): its id, its version, what it needs, and an implementation other modules
// reach through the registry.
//
//   source.waterLog          the local water log (adds and removals)
//   source.weather.forecast  the saved Open-Meteo forecasts
//   model.fc.bench           the bench's FC loss variants and their projection runs
//   model.cya                the CYA path (rain, salt and stabilizer)
//   model.ph                 the pH variants and their projection runs
//   model.parameters         the model's parameters (apparent volume, depth, rain k, cell output)
//   evaluator.bench          the scoring of every available model against the tests
//
// The bench does its scheduled work only while evaluator.bench is available; otherwise it says why in its status.
import type { CapabilityDecl, CapabilityStatus } from '../../../controller/plugins/HostApi';
import { host } from './host';
import { autoSwgBench } from './AutoSwgBench';
import { FORECAST_IMPL, WATER_LOG_IMPL } from './sources';
import { shortNameOf } from './AutoSwgBenchModel';

const need = (id: string, optional?: boolean) => ({ id: id, version: '1.0', optional: optional });

export const MODULES: CapabilityDecl[] = [
    {
        id: 'source.waterLog', kind: 'source', version: '1.0', label: 'Water added and removed (the local log)',
        impl: WATER_LOG_IMPL
    },
    {
        id: 'source.weather.forecast', kind: 'source', version: '1.0', label: 'The weather forecast (Open-Meteo, saved at each check)',
        needs: [need('source.location')],
        impl: FORECAST_IMPL
    },
    {
        id: 'model.fc.bench', kind: 'model', version: '1.3', label: 'The bench\'s FC loss models',
        needs: [need('source.poolmath.log'), need('source.chlorinator.log'), need('source.weather.hours', true), need('source.weather.forecast', true),
            need('source.waterTemp.hours', true), need('source.pump.hours', true), need('source.solarTemp.hours', true), need('source.waterLog', true), need('source.level.daily', true), need('model.cya', true)],
        // the FC model contract (HostApi FcProjectionModel); `variant` is a variant id, the main one when left out
        impl: {
            label: 'Model Bench (main variant unless one is named)',
            variants: () => autoSwgBench.fcVariants().map(v => ({ id: v.id, version: v.version, label: v.label, tag: v.tag, short: shortNameOf(v, autoSwgBench.liveWindowDays()) })),
            runs: (from: number, to: number, variant?: string) => autoSwgBench.projectionRunsOf(from, to, variant),
            latest: (asOf: number = Date.now(), variant?: string) => autoSwgBench.projectionRunsOf(asOf - 10 * 86400000, asOf, variant).slice(-1)[0],
            // 1.1: SWG Assist's shadow model reads this (design section 15)
            controlInput: (asOf: number, variant?: string) => autoSwgBench.controlInputOf(asOf, variant),
            // 1.2: SWG Assist's active model reads this; it runs a check now and gives that run
            estimate: (asOf: number, variant?: string) => autoSwgBench.estimateAt(asOf, variant),
            // 1.3: SWG Assist's projection log reads the line of each run a model drove
            lineAt: (variant: string, version: number, run: number, times: number[]) => autoSwgBench.lineAt(variant, version, run, times)
        }
    },
    {
        id: 'model.cya', kind: 'model', version: '1.0', label: 'The CYA path',
        needs: [need('source.poolmath.log'), need('source.weather.hours', true), need('source.salt.daily', true), need('source.waterLog', true)],
        impl: { report: (days: number) => autoSwgBench.cyaReport(days, false) }
    },
    {
        id: 'model.ph', kind: 'model', version: '1.0', label: 'The pH models',
        needs: [need('source.poolmath.log'), need('source.pump.hours', true), need('source.waterTemp.hours', true)],
        impl: { runs: (from: number, to: number) => autoSwgBench.chemRuns(from, to), report: (days: number) => autoSwgBench.chemReport(days, false) }
    },
    {
        id: 'model.parameters', kind: 'model', version: '1.0', label: 'The model\'s parameters (apparent volume, depth, rain k)',
        needs: [need('source.poolmath.log'), need('source.salt.daily', true), need('model.cya', true)],
        impl: { get: () => autoSwgBench.parametersCached() }
    },
    {
        id: 'evaluator.bench', kind: 'evaluator', version: '1.0', label: 'The Model Bench (scores the models against the tests)',
        needs: [need('model.fc.bench'), need('model.ph', true), need('model.fc.swgAssist', true)],
        ready: () => autoSwgBench.getSettings().enabled ? true : 'the bench is off in its settings',
        impl: { scoreboard: () => autoSwgBench.scoreboardCached() }
    }
];

// Registers the modules; a module the registry refuses is logged and left out (the others still register).
export function registerModules(): string[] {
    const h = host();
    if (!h.registry) return [];
    const refused: string[] = [];
    for (const m of MODULES) {
        try { h.registry.provide(m); }
        catch (err) { refused.push(m.id); h.logger.warn(`Pool Assist: ${m.id} was not registered: ${err && err.message}`); }
    }
    return refused;
}

// Whether the bench may run its scheduled work: true, or why not. A host without a registry (API 1.1) is taken as ready.
export function benchGate(): true | string {
    const h = host();
    if (!h.registry) return true;
    const st = h.registry.status('evaluator.bench');
    if (!st) return 'evaluator.bench is not registered';
    return st.available ? true : (st.reason || 'not available');
}

// The registry as the plugin's routes show it: every capability, njsPC's and the plugin's.
export function moduleList(): { capabilities: CapabilityStatus[] } { const h = host(); return { capabilities: h.registry ? h.registry.list() : [] }; }
