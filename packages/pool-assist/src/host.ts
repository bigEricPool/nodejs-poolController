// Pool Assist: the host API this plugin instance was started with (controller/plugins/HostApi.ts in njsPC). Every file of the plugin reaches njsPC
// only through host(); nothing imports njsPC. set at start(), cleared at stop().
import type { HostApi } from '../../../controller/plugins/HostApi';
import * as path from 'path';

let current: HostApi | undefined;

export function setHost(api: HostApi | undefined) { current = api; }
export function host(): HostApi {
    if (!current) throw new Error('Pool Assist is not started');
    return current;
}
export function hasHost(): boolean { return !!current; }
// A file in njsPC's data folder (where the bench's files have always been).
export function dataFile(name: string): string { return path.join(host().dataDir, name); }
// The host's logger; a quiet stand-in before start (pure helpers called from tests).
export const log = {
    error: (m: string) => { if (current) current.logger.error(m); },
    warn: (m: string) => { if (current) current.logger.warn(m); },
    info: (m: string) => { if (current) current.logger.info(m); },
    verbose: (m: string) => { if (current) current.logger.verbose(m); },
    debug: (m: string) => { if (current) current.logger.debug(m); }
};
// The bench's pause between pieces of work, on a host timer once started. Once stop() has begun (abortWork) a pause rejects, so a long job ends
// at its next pause; its own catch logs it and its finally clears its busy flag.
let aborting = false;
export function abortWork(on: boolean = true) { aborting = on; }
export function isAborting(): boolean { return aborting; }
export function pause(ms: number): Promise<void> {
    if (aborting) return Promise.reject(new Error('Pool Assist is stopping'));
    if (current) return current.timers.sleep(ms);
    return new Promise<void>(resolve => setTimeout(resolve, ms));
}
// Gives the event loop back once `budgetMs` of work has passed since the last time (design section 6): long loops call this at every step, so no
// stretch of the bench's work holds njsPC much longer than the budget. Rejects once stop() has begun, like pause.
export const YIELD_BUDGET_MS = 20;
let lastYield = Date.now();
export function yieldIfDue(budgetMs: number = YIELD_BUDGET_MS): Promise<void> | undefined {
    if (aborting) return Promise.reject(new Error('Pool Assist is stopping'));
    if (Date.now() - lastYield < budgetMs) return undefined;
    return pause(0).then(() => { lastYield = Date.now(); });
}
export function markYield() { lastYield = Date.now(); }
