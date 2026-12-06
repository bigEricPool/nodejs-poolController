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

// The moment a check works from. When SWG Assist's calculation is triggered (begin), that time is what every model at the check works from: the active
// model asked before the calculation (makeEstimator), and the bench's check after the apply (benchCheckTime), so none of them sees what was logged during
// the check. A bench check with no calculation in the last BENCH_TRIGGER_MS (a manual Apply much later, say) works from the time it runs.
import { BuiltInNumbers, chooseEstimate, EstimateChoice } from './SwgAssistEstimator';

export const BENCH_TRIGGER_MS = 10 * 60000;

export class CheckTrigger {
    private at = 0;
    constructor(private clock: () => number = Date.now) { }
    // A calculation was triggered now; returns the time.
    public begin(): number { this.at = this.clock(); return this.at; }
    // The time the bench's check after the apply works from.
    public benchCheckTime(): number {
        const now = this.clock();
        return this.at > 0 && now - this.at >= 0 && now - this.at < BENCH_TRIGGER_MS ? this.at : now;
    }
}
export const checkTrigger = new CheckTrigger();

export interface EstimatorDeps {
    newestArchivedFc(): number;                 // the newest FC test in the PoolMath archive (ms), what the bench reads its tests from
    refreshArchive?: () => Promise<any>;        // brings the archive up to date (absent without a share code)
    choose?: typeof chooseEstimate;             // the models asked in turn (SwgAssistEstimator.ts)
    warn?: (msg: string) => void;
}
// What the calculation asks once it knows the newest FC test: the archive brought up to date when it does not have that test yet, then the models asked in
// turn, each as of the trigger time.
export function makeEstimator(models: string[], triggerAt: number, deps: EstimatorDeps): (b: BuiltInNumbers) => Promise<EstimateChoice> {
    const choose = deps.choose || chooseEstimate;
    return async (b: BuiltInNumbers) => {
        try { if (deps.refreshArchive && deps.newestArchivedFc() < b.lastFcMs - 60000) await deps.refreshArchive(); }
        catch (err) { if (deps.warn) deps.warn(`SWG Assist: could not bring the PoolMath archive up to date for the active model: ${err && err.message}`); }
        return choose(models, triggerAt, b);
    };
}
