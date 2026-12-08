// Pool Assist plugin: the SWG Assist Model Bench as a plugin njsPC loads (upstream-drafts/pool-assist-plugin-design.md). njsPC calls start() with
// its host API (controller/plugins/HostApi.ts) and stop() before a reload; everything the bench reaches in njsPC goes through that API.
//
// The routes are the bench's own, at the paths dashPanel has always used:
//   GET  /state/autoSwg/bench                    the scoreboard
//   GET  /state/autoSwg/bench/scores?days=       every score row (&format=csv downloads them)
//   POST /state/autoSwg/bench/replay?since=      works the scores out over the past
//   POST /state/autoSwg/bench/redraw[?since=]    each model's FC projection worked out again: now, or every check's since then; GET its progress
//   POST /state/autoSwg/bench/simulate           the closed-loop simulator; GET /state/autoSwg/bench/sim its status
//   GET  /state/autoSwg/bench/cya|chem|water     the CYA path, the water balance, the water level
//   GET  /state/autoSwg/bench/parameters         the model's parameters, read-only (apparent volume, depth, rain k, cell output, fits)
//   POST /state/autoSwg/bench/water, DELETE /state/autoSwg/bench/water/:id   the local water log
//   GET  /state/autoSwg/bench/modules            the capability registry: every source, model and controller, available or why not
//   GET/PUT /config/autoSwg/bench                the bench settings
import type { HostApi, PluginManifest, PluginStatus } from '../../../controller/plugins/HostApi';
import { abortWork, setHost } from './host';
import { autoSwgBench } from './AutoSwgBench';
import { registerBenchHistorySource } from './AutoSwgBenchHistorySource';
import { benchGate, moduleList, registerModules } from './modules';

declare const __POOL_ASSIST_VERSION__: string;
declare const __POOL_ASSIST_COMMIT__: string;
declare const __POOL_ASSIST_BUILT_AT__: string;
declare const __POOL_ASSIST_API__: string;
const def = (f: () => string, d: string | undefined): string | undefined => { try { return f(); } catch (err) { return d; } };

export const manifest: PluginManifest = {
    name: 'pool-assist',
    version: def(() => __POOL_ASSIST_VERSION__, '0.0.0-dev') as string,
    // set by build.mjs from njsPC's API_VERSION; the fallback is for the tests, which run the source
    apiVersion: def(() => __POOL_ASSIST_API__, '1.0') as string,
    commit: def(() => __POOL_ASSIST_COMMIT__, undefined),
    builtAt: def(() => __POOL_ASSIST_BUILT_AT__, undefined)
};

// The files the bench cannot rebuild, for njsPC's backup (design section 8): the settings, the water log, the CYA record, and the live rows of
// its logs (the scores, the frozen fits, the pH fits and scores, each check's FC and pH projections, the saved forecasts). Replay rows are left out:
// a replay works them out again.
const LIVE_ONLY = { field: 'replay', equals: true };
export const BACKUP_FILES = [
    'autoSwgBench.json', 'waterLog.json', 'autoSwgBenchCya.jsonl', 'autoSwgBenchForecast.jsonl', 'autoSwgBenchFc.jsonl', 'autoSwgBenchChem.jsonl',
    { name: 'autoSwgBenchScores.jsonl', dropLinesWhere: LIVE_ONLY }, { name: 'autoSwgBenchFits.jsonl', dropLinesWhere: LIVE_ONLY },
    { name: 'autoSwgBenchChemScores.jsonl', dropLinesWhere: LIVE_ONLY }
];

let started: number | undefined;
let stopping = false;

export async function start(api: HostApi): Promise<void> {
    setHost(api);
    abortWork(false);
    stopping = false;
    const st = api.routes.router();
    // the scoreboard is worked out by the bench's queue after each job, not here (?fresh=1 works it out again first)
    st.get('/', async (req: any, res: any, next: any) => {
        try { return res.status(200).send(await autoSwgBench.scoreboardCached(String(req.query.fresh) === '1')); } catch (err) { next(err); }
    });
    // the model's parameters, read-only, for sanity checks (apparent volume, depth, rain k, cell output, fits)
    st.get('/parameters', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.parametersCached()); } catch (err) { next(err); }
    });
    st.get('/modules', (req: any, res: any, next: any) => {
        try { return res.status(200).send(moduleList()); } catch (err) { next(err); }
    });
    st.get('/scores', (req: any, res: any, next: any) => {
        try {
            const days = Math.max(1, Math.min(548, parseInt(req.query.days as string, 10) || 90));
            if (req.query.format === 'csv') { res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename="autoSwgBenchScores.csv"'); return res.status(200).send(autoSwgBench.scoresCsv(days)); }
            return res.status(200).send(autoSwgBench.scores(days));
        } catch (err) { next(err); }
    });
    // each model's FC projection worked out again (no fit, no score): now on the last check's fits, answering when it is drawn; or with ?since=
    // (days or a date) every check's since then, each at its own check, in the queue (202; GET /redraw for its progress)
    st.post('/redraw', async (req: any, res: any, next: any) => {
        try {
            const q = (req.query.since as string) || '';
            if (q) {
                const since = /^\d+$/.test(q) ? Date.now() - parseInt(q, 10) * 86400000 : new Date(q).getTime();
                if (!isFinite(since)) return res.status(400).send({ error: 'since: a number of days, or a date' });
                void autoSwgBench.redraw(since);
                return res.status(202).send({ started: true, since: new Date(since).toISOString() });
            }
            await autoSwgBench.redraw();
            return res.status(200).send({ redrawn: autoSwgBench.lastRedraw ? new Date(autoSwgBench.lastRedraw).toISOString() : undefined });
        } catch (err) { next(err); }
    });
    st.get('/redraw', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.redrawState); } catch (err) { next(err); }
    });
    st.post('/replay', (req: any, res: any, next: any) => {
        try {
            const q = (req.query.since as string) || '';
            let since = /^\d+$/.test(q) ? Date.now() - parseInt(q, 10) * 86400000 : new Date(q).getTime();
            if (!isFinite(since)) since = Date.now() - 120 * 86400000;
            void autoSwgBench.replay(since);
            return res.status(202).send({ started: true, since: new Date(since).toISOString() });
        } catch (err) { next(err); }
    });
    st.post('/simulate', (req: any, res: any, next: any) => {
        try {
            const q: any = req.query;
            void autoSwgBench.simulate({ rhythm: q.rhythm, seeds: parseInt(q.seeds, 10), days: parseInt(q.days, 10), runWindow: q.runWindow === 'sunOffset' ? 'sunOffset' : q.runWindow === 'sun' ? 'sun' : undefined });
            return res.status(202).send(autoSwgBench.simStatus());
        } catch (err) { next(err); }
    });
    st.get('/sim', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.simStatus()); } catch (err) { next(err); }
    });
    st.get('/cya', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.cyaReport(Number(req.query.days) || 120)); } catch (err) { next(err); }
    });
    st.get('/chem', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.chemReport(Number(req.query.days) || 120)); } catch (err) { next(err); }
    });
    // each hourly input day by day: read, filled or missing (a report: changes nothing)
    st.get('/coverage', async (req: any, res: any, next: any) => {
        try { return res.status(200).send(await autoSwgBench.coverageReport(Number(req.query.days) || 30)); } catch (err) { next(err); }
    });
    // worked out by the bench's queue and kept for the hour (waterReportCached), not on the request
    st.get('/water', async (req: any, res: any, next: any) => {
        try { return res.status(200).send(await autoSwgBench.waterReportCached(Number(req.query.days) || 30)); } catch (err) { next(err); }
    });
    st.post('/water', (req: any, res: any, next: any) => {
        try {
            const e = autoSwgBench.addWater(req.body);
            if (!e) return res.status(400).send({ error: 'Give t (not in the future), and kind add or remove with inches (above 0, at most 60), or kind level with level (inches against your mark, at most 36 either way).' });
            return res.status(200).send(e);
        } catch (err) { next(err); }
    });
    st.delete('/water/:id', (req: any, res: any, next: any) => {
        try { return autoSwgBench.removeWater(req.params.id) ? res.status(200).send({ removed: req.params.id }) : res.status(404).send({ error: 'No such entry.' }); } catch (err) { next(err); }
    });
    api.routes.mount('/state/autoSwg/bench', st);

    const cf = api.routes.router();
    cf.get('/', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.getSettings()); } catch (err) { next(err); }
    });
    cf.put('/', (req: any, res: any, next: any) => {
        try { return res.status(200).send(autoSwgBench.putSettings(req.body)); } catch (err) { next(err); }
    });
    api.routes.mount('/config/autoSwg/bench', cf);

    api.events.on('readings', now => autoSwgBench.onReadings(now));
    api.events.on('check', now => autoSwgBench.onCheck(now));
    registerBenchHistorySource();
    api.backup.declareFiles(BACKUP_FILES);
    registerModules();
    autoSwgBench.gate = benchGate;
    // the row files read in the background, so the first History load or scoreboard does not read them in one go
    void autoSwgBench.warmRows();
    started = api.now();
}

// Asks the running work to finish at its next pause and waits for it (the host gives up after its own timeout and refuses the reload).
export async function stop(reason: string): Promise<void> {
    stopping = true;
    await autoSwgBench.stop();
    autoSwgBench.gate = undefined;
    setHost(undefined);
    started = undefined;
}

export function status(): PluginStatus {
    return Object.assign({ name: manifest.name, version: manifest.version, commit: manifest.commit, builtAt: manifest.builtAt, startedAt: started ? new Date(started).toISOString() : undefined, stopping: stopping }, autoSwgBench.runStatus());
}
