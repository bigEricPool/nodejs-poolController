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
// Modbus RTU frames for generic sensors (read holding registers, function 0x03). Pure functions only, so they can be tested without a port.
// A request is [address, 0x03, startHi, startLo, countHi, countLo, crcLo, crcHi]; a reply is [address, 0x03, byteCount, data..., crcLo, crcHi]
// with each register high byte first, or the exception reply [address, 0x83, code, crcLo, crcHi]. The CRC is the one the Regal and Neptune
// pump code uses (computeCRC16), sent low byte first.
import { computeCRC16 } from '../comms/messages/Messages';

export const FC_READ_HOLDING = 0x03;

// The full request frame, CRC included.
export function buildReadRequest(address: number, start: number, count: number, fc: number = FC_READ_HOLDING): number[] {
    if (!Number.isInteger(address) || address < 1 || address > 247) throw new RangeError(`Modbus address ${address} is not 1 to 247`);
    if (!Number.isInteger(start) || start < 0 || start > 0xFFFF) throw new RangeError(`Modbus register ${start} is not 0 to 65535`);
    if (!Number.isInteger(count) || count < 1 || count > 125) throw new RangeError(`Modbus register count ${count} is not 1 to 125`);
    return withCrc([address, fc, (start >> 8) & 0xFF, start & 0xFF, (count >> 8) & 0xFF, count & 0xFF]);
}
// The frame with its CRC appended (low byte first).
export function withCrc(bytes: number[]): number[] {
    const crc = computeCRC16(bytes);
    return bytes.concat([crc & 0xFF, (crc >> 8) & 0xFF]);
}
// True when the last two bytes are the CRC of the rest.
export function crcOk(frame: number[]): boolean {
    if (!frame || frame.length < 4) return false;
    const crc = computeCRC16(frame.slice(0, -2));
    return frame[frame.length - 2] === (crc & 0xFF) && frame[frame.length - 1] === ((crc >> 8) & 0xFF);
}

export type ModbusError = 'short' | 'crc' | 'address' | 'function' | 'exception' | 'bytecount';
export type ReadResult = { ok: true, registers: number[] } | { ok: false, error: ModbusError, code?: number, text: string };

// Standard exception codes, for the fault text.
const EXCEPTIONS: { [code: number]: string } = {
    1: 'illegal function', 2: 'illegal data address', 3: 'illegal data value', 4: 'device failure', 5: 'acknowledge', 6: 'device busy'
};

// Checks a reply against the request it answers and returns the registers (unsigned 16 bit).
export function parseReadResponse(frame: number[], address: number, count: number, fc: number = FC_READ_HOLDING): ReadResult {
    if (!Array.isArray(frame) || frame.length < 5) return { ok: false, error: 'short', text: `reply too short (${frame ? frame.length : 0} bytes)` };
    if (!crcOk(frame)) return { ok: false, error: 'crc', text: 'reply CRC does not match' };
    if (frame[0] !== address) return { ok: false, error: 'address', text: `reply from address ${frame[0]}, expected ${address}` };
    if (frame[1] === (fc | 0x80)) {
        const code = frame[2];
        return { ok: false, error: 'exception', code: code, text: `exception ${code} (${EXCEPTIONS[code] || 'unknown'})` };
    }
    if (frame[1] !== fc) return { ok: false, error: 'function', text: `reply function ${frame[1]}, expected ${fc}` };
    const byteCount = frame[2];
    if (byteCount !== count * 2 || frame.length !== byteCount + 5) return { ok: false, error: 'bytecount', text: `reply byte count ${byteCount}, expected ${count * 2}` };
    const registers: number[] = [];
    for (let i = 0; i < count; i++) registers.push((frame[3 + i * 2] << 8) | frame[4 + i * 2]);
    return { ok: true, registers: registers };
}
// A register as a signed 16 bit value (the level sensor's temperature is INT16).
export function toInt16(v: number): number { return v & 0x8000 ? v - 0x10000 : v; }
// The read reply a device would send, for the simulator and the tests.
export function buildReadResponse(address: number, registers: number[], fc: number = FC_READ_HOLDING): number[] {
    const data: number[] = [];
    for (const r of registers) data.push((r >> 8) & 0xFF, r & 0xFF);
    return withCrc([address, fc, data.length].concat(data));
}
export function buildExceptionResponse(address: number, code: number, fc: number = FC_READ_HOLDING): number[] {
    return withCrc([address, fc | 0x80, code]);
}
export function toHex(bytes: number[]): string { return (bytes || []).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' '); }
