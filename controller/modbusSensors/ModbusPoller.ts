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
// Polling for Modbus sensors: one loop per RS485 port, so only one request is ever outstanding on a port. A request that gets no valid reply
// is retried, then counted as a failed poll; a sensor is marked faulted after `faultAfter` failed polls in a row and cleared by its next good
// reply. Nothing here throws to its caller: every failure becomes a result, so a dead or unplugged sensor only delays the next job on its port.
import { buildReadRequest, parseReadResponse, ReadResult } from './ModbusFrame';

export interface ReadRequest { portId: number; address: number; start: number; count: number; timeoutMs: number; }
// Sends one read and resolves with the reply frame (CRC included), or rejects (no reply in time, port closed, write error).
export interface ModbusTransport { readAsync(req: ReadRequest): Promise<number[]>; }
export class ModbusTimeoutError extends Error { constructor(msg: string = 'no reply') { super(msg); this.name = 'ModbusTimeoutError'; } }

export type PollResult = { ok: true, registers: number[], tries: number } | { ok: false, text: string, tries: number, timeout: boolean };

// One read with retries. Never rejects.
export async function readWithRetries(transport: ModbusTransport, req: ReadRequest, retries: number): Promise<PollResult> {
    let last: PollResult = { ok: false, text: 'not sent', tries: 0, timeout: false };
    const tries = Math.max(0, Math.floor(retries || 0)) + 1;
    for (let i = 1; i <= tries; i++) {
        try {
            const frame = await transport.readAsync(req);
            const r: ReadResult = parseReadResponse(frame, req.address, req.count);
            if (r.ok === true) return { ok: true, registers: r.registers, tries: i };
            // An exception reply is an answer: retrying will not change it.
            last = { ok: false, text: r.text, tries: i, timeout: false };
            if (r.error === 'exception') return last;
        } catch (err) {
            const timeout = err instanceof ModbusTimeoutError;
            last = { ok: false, text: err && err.message ? err.message : String(err), tries: i, timeout: timeout };
        }
    }
    return last;
}
// The request frame for a read, for logging.
export function requestFrame(req: ReadRequest): number[] { return buildReadRequest(req.address, req.start, req.count); }

// Good and failed polls of one sensor, and its fault flag.
export class SensorHealth {
    public okCount = 0;
    public errorCount = 0;
    public consecutiveFailures = 0;
    public faulted = false;
    public lastError: string;
    constructor(public faultAfter: number = 3) { }
    // Returns true when the fault flag changed.
    public success(): boolean {
        this.okCount++;
        this.consecutiveFailures = 0;
        if (this.faulted) { this.faulted = false; return true; }
        return false;
    }
    public failure(text: string): boolean {
        this.errorCount++;
        this.consecutiveFailures++;
        this.lastError = text;
        if (!this.faulted && this.consecutiveFailures >= Math.max(1, this.faultAfter)) { this.faulted = true; return true; }
        return false;
    }
}

// A job a port runs: `run` is awaited (and any error it throws is caught), then the job is due again `intervalMs()` later.
export interface PollJob { key: string; intervalMs(): number; run(): Promise<void>; }
interface JobEntry { job: PollJob; dueAt: number; }

// Runs the jobs of one port one at a time, earliest due first.
export class PortPoller {
    private _jobs = new Map<string, JobEntry>();
    private _timer: NodeJS.Timeout;
    private _running: Promise<void>;
    private _stopped = true;
    constructor(public portId: number, private onError?: (key: string, err: any) => void) { }
    public get size(): number { return this._jobs.size; }
    public has(key: string): boolean { return this._jobs.has(key); }
    // Adds or replaces a job; it first runs after `delayMs`.
    public add(job: PollJob, delayMs: number = 0) {
        this._jobs.set(job.key, { job: job, dueAt: Date.now() + Math.max(0, delayMs) });
        this.arm();
    }
    public remove(key: string) { this._jobs.delete(key); this.arm(); }
    // Makes a job due now (or after delayMs), for example when its interval just got shorter.
    public reschedule(key: string, delayMs: number = 0) {
        const e = this._jobs.get(key);
        if (e) { e.dueAt = Date.now() + Math.max(0, delayMs); this.arm(); }
    }
    public start() { this._stopped = false; this.arm(); }
    public async stopAsync() {
        this._stopped = true;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        if (this._running) { try { await this._running; } catch (err) { } }
    }
    private next(): JobEntry {
        let best: JobEntry;
        for (const e of this._jobs.values()) if (!best || e.dueAt < best.dueAt) best = e;
        return best;
    }
    private arm() {
        if (this._stopped || this._running) return;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        const e = this.next();
        if (!e) return;
        this._timer = setTimeout(() => { this._timer = null; this.runDue(); }, Math.max(0, e.dueAt - Date.now()));
        if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    }
    private runDue() {
        if (this._stopped || this._running) return;
        const e = this.next();
        if (!e) return;
        if (e.dueAt > Date.now()) { this.arm(); return; }
        this._running = (async () => {
            try { await e.job.run(); }
            catch (err) { if (this.onError) { try { this.onError(e.job.key, err); } catch (e2) { } } }
            finally {
                // The job may have been removed or replaced while it ran.
                const cur = this._jobs.get(e.job.key);
                if (cur === e) {
                    let ms = 1000;
                    try { ms = e.job.intervalMs(); } catch (err) { }
                    e.dueAt = Date.now() + Math.max(100, isFinite(ms) ? ms : 1000);
                }
                this._running = null;
                this.arm();
            }
        })();
    }
}
