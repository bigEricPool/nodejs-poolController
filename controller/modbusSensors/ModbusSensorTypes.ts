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
// The sensor types njsPC can poll, from their datasheets. Only reads (function 0x03) are ever sent: no register is written, so a wrong
// address can never change a sensor's own address or baud rate.
//
// uv     Seeed 101991048 RS485 UV radiation sensor (240-395 nm). Register 0x0000 = UV in whole W/m2, range 0-200. Default address 47,
//        9600 8N1, response 200 ms.
// level  Seeed 101991041 RS485 750 cm ultrasonic level sensor (A01). Register 0x0100 = distance after the sensor's own filtering (mm,
//        about 500 ms), 0x0101 = one real-time distance (mm, about 100 ms), 0x0102 = temperature (INT16, 0.1 C). Blind zone 28 cm,
//        range up to 750 cm, accuracy +/-(1 cm + 0.3% of the distance). Default address 1, 9600 8N1.
//
// Neither datasheet gives an error value. A reading is refused (not stored, counted as a bad reading) when it is outside what the sensor can
// measure: 0xFFFF from either, a distance of 0, inside the blind zone or past the range, or UV above its range.
import { toInt16 } from './ModbusFrame';

export type ModbusSensorType = 'uv' | 'level';
export const SENSOR_TYPES: ModbusSensorType[] = ['uv', 'level'];

export const UV_REGISTER = 0x0000;
export const UV_MAX = 200;
export const LEVEL_REGISTER_FILTERED = 0x0100;
export const LEVEL_REGISTER_REALTIME = 0x0101;
export const LEVEL_REGISTER_TEMP = 0x0102;
export const LEVEL_BLIND_MM = 280;
export const LEVEL_MAX_MM = 7500;
export const MM_PER_IN = 25.4;

// What each type is polled with, and its defaults.
export interface TypeInfo { label: string; units: string; defaultAddress: number; defaultPollSeconds: number; timeoutMs: number; }
export const TYPE_INFO: { [type: string]: TypeInfo } = {
    uv: { label: 'UV radiation', units: 'W/m2', defaultAddress: 47, defaultPollSeconds: 30, timeoutMs: 1000 },
    level: { label: 'Water level (ultrasonic)', units: 'in', defaultAddress: 1, defaultPollSeconds: 60, timeoutMs: 1500 }
};

export interface Decoded { ok: boolean; value?: number; text?: string; }

export function decodeUv(reg: number): Decoded {
    if (reg === 0xFFFF) return { ok: false, text: 'UV reading 0xFFFF (no valid value)' };
    if (reg > UV_MAX) return { ok: false, text: `UV reading ${reg} W/m2 is above the sensor's 0-${UV_MAX} range` };
    return { ok: true, value: reg };
}
export function decodeDistance(reg: number): Decoded {
    if (reg === 0xFFFF || reg === 0) return { ok: false, text: `distance reading ${reg} (no valid echo)` };
    if (reg < LEVEL_BLIND_MM) return { ok: false, text: `distance ${reg} mm is inside the ${LEVEL_BLIND_MM / 10} cm blind zone` };
    if (reg > LEVEL_MAX_MM) return { ok: false, text: `distance ${reg} mm is past the ${LEVEL_MAX_MM / 10} cm range` };
    return { ok: true, value: reg };
}
export function decodeTemperature(reg: number): Decoded {
    const c = toInt16(reg) / 10;
    if (c < -40 || c > 100) return { ok: false, text: `sensor temperature ${c} C is not plausible` };
    return { ok: true, value: c };
}
// The level against the mark in mm (+ above it): the water is closer to the sensor when it is higher.
export function levelMm(distanceMm: number, zeroDistanceMm: number): number { return zeroDistanceMm - distanceMm; }
export function levelInUnits(distanceMm: number, zeroDistanceMm: number, units: string): number {
    const mm = levelMm(distanceMm, zeroDistanceMm);
    return units === 'mm' ? mm : Math.round(mm / MM_PER_IN * 1000) / 1000;
}
// The zero distance that makes the current distance read `level` (in the given units) against the mark.
export function zeroFromLevel(distanceMm: number, level: number, units: string): number {
    const mm = units === 'mm' ? level : level * MM_PER_IN;
    return Math.round((distanceMm + mm) * 10) / 10;
}
