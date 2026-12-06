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
// A simulated Modbus responder, for trying the sensors without hardware (a sensor with `simulate: true` is read through it instead of its
// port) and for the tests. It answers at the frame level, so the request building and reply parsing are the real ones. UV follows the sun
// (a half sine from 06:00 to 18:00, up to 180 W/m2, with passing frame shadows); the level distance drifts slowly down (evaporation, about
// 5 mm a day) and moves with the equipment offset the caller gives (pumps and valves). It can drop replies or corrupt them on purpose.
import { buildExceptionResponse, buildReadResponse, crcOk } from './ModbusFrame';
import { LEVEL_REGISTER_FILTERED, LEVEL_REGISTER_REALTIME, LEVEL_REGISTER_TEMP, UV_REGISTER } from './ModbusSensorTypes';
import { ModbusTimeoutError, ModbusTransport, ReadRequest } from './ModbusPoller';
import { buildReadRequest } from './ModbusFrame';

export interface SimDevice {
    type: 'uv' | 'level';
    address: number;
    baseDistanceMm?: number;        // level: distance at the start
    evapMmPerDay?: number;          // level: how fast the water falls
    offsetMm?: () => number;        // level: added to the level by the running equipment (+ raises the water)
    noiseMm?: number;               // level: random spread of one reading
    peakUv?: number;                // uv: the noon value on a clear day
    tempC?: number;
}
export interface SimFaults { timeoutRate?: number; crcRate?: number; exceptionRate?: number; }

export class ModbusSimulator {
    private _devices = new Map<string, SimDevice>();
    private _start = Date.now();
    public faults: SimFaults = {};
    public requests = 0;
    constructor(private rand: () => number = Math.random, private now: () => number = Date.now) { this._start = this.now(); }
    public add(portId: number, d: SimDevice) { this._devices.set(`${portId}:${d.address}`, d); }
    public clear() { this._devices.clear(); }
    // The reply frame to a request frame, or undefined when the device stays silent (unknown address, bad request, simulated timeout).
    public respond(portId: number, request: number[]): number[] {
        this.requests++;
        if (!crcOk(request) || request.length !== 8) return undefined;
        const addr = request[0], fc = request[1];
        const d = this._devices.get(`${portId}:${addr}`);
        if (!d) return undefined;
        if (this.rand() < (this.faults.timeoutRate || 0)) return undefined;
        if (fc !== 0x03) return buildExceptionResponse(addr, 1, fc);
        if (this.rand() < (this.faults.exceptionRate || 0)) return buildExceptionResponse(addr, 4);
        const start = (request[2] << 8) | request[3], count = (request[4] << 8) | request[5];
        const regs: number[] = [];
        for (let i = 0; i < count; i++) {
            const v = this.register(d, start + i);
            if (typeof v === 'undefined') return buildExceptionResponse(addr, 2);
            regs.push(v & 0xFFFF);
        }
        const frame = buildReadResponse(addr, regs);
        if (this.rand() < (this.faults.crcRate || 0)) frame[frame.length - 1] ^= 0x5A;
        return frame;
    }
    private register(d: SimDevice, reg: number): number {
        const t = this.now();
        if (d.type === 'uv') {
            if (reg !== UV_REGISTER) return undefined;
            const dt = new Date(t), h = dt.getHours() + dt.getMinutes() / 60;
            let uv = h > 6 && h < 18 ? (d.peakUv || 180) * Math.sin(Math.PI * (h - 6) / 12) : 0;
            if (uv > 0 && this.rand() < 0.15) uv *= 0.3;       // a frame shadow
            return Math.max(0, Math.min(200, Math.round(uv)));
        }
        if (reg === LEVEL_REGISTER_FILTERED || reg === LEVEL_REGISTER_REALTIME) {
            const days = (t - this._start) / 86400000;
            const off = d.offsetMm ? d.offsetMm() || 0 : 0;
            const noise = (this.rand() - 0.5) * 2 * (d.noiseMm === undefined ? 1.5 : d.noiseMm);
            return Math.round((d.baseDistanceMm || 600) + days * (d.evapMmPerDay === undefined ? 5 : d.evapMmPerDay) - off + noise);
        }
        if (reg === LEVEL_REGISTER_TEMP) return Math.round((d.tempC === undefined ? 25 : d.tempC) * 10);
        return undefined;
    }
}

// Reads through a simulator, with the same timing a port would have.
export class SimulatedTransport implements ModbusTransport {
    constructor(public sim: ModbusSimulator, public replyDelayMs: number = 50) { }
    public async readAsync(req: ReadRequest): Promise<number[]> {
        const frame = this.sim.respond(req.portId, buildReadRequest(req.address, req.start, req.count));
        if (!frame) {
            await new Promise(res => setTimeout(res, req.timeoutMs));
            throw new ModbusTimeoutError(`no reply from address ${req.address} in ${req.timeoutMs} ms (simulated)`);
        }
        if (this.replyDelayMs > 0) await new Promise(res => setTimeout(res, this.replyDelayMs));
        return frame;
    }
}
