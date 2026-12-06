// Modbus RTU sensors (controller/modbusSensors): frames and CRC against the datasheets' own examples, reply parsing, scaling, retries,
// timeouts and the fault flag, one-at-a-time polling, the simulator, the level analysis and the history files.
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger/Logger', () => ({ logger: {
    error: () => {}, warn: () => {}, info: () => {}, verbose: () => {}, debug: () => {}, silly: () => {},
} }));
// The real Messages module is loaded, and through the route modules it reaches app.ts, whose import would start njsPC.
vi.mock('../../app', () => ({ startPacketCapture: async () => {}, stopPacketCaptureAsync: async () => {} }));

import { buildExceptionResponse, buildReadRequest, buildReadResponse, crcOk, parseReadResponse, toInt16 } from '../../controller/modbusSensors/ModbusFrame';
import { decodeDistance, decodeTemperature, decodeUv, levelInUnits, zeroFromLevel } from '../../controller/modbusSensors/ModbusSensorTypes';
import { ModbusTimeoutError, ModbusTransport, PortPoller, readWithRetries, ReadRequest, SensorHealth } from '../../controller/modbusSensors/ModbusPoller';
import { ModbusSimulator, SimulatedTransport } from '../../controller/modbusSensors/ModbusSimulator';
import {
    commonSignature, LevelReading, nextScheduled, offsets, parseTimes, signatureOf, summarizeSession, transitions
} from '../../controller/modbusSensors/LevelAnalysis';
import { RollingMean, SensorLog, uvHourOf } from '../../controller/modbusSensors/SensorLog';
import { Inbound, Protocol } from '../../controller/comms/messages/Messages';
import { sys } from '../../controller/Equipment';

const hex = (s: string) => s.trim().split(/\s+/).map(b => parseInt(b, 16));
const MIN = 60000;

describe('Modbus frames against the datasheet examples', () => {
    it('builds the level sensor read requests byte for byte', () => {
        expect(buildReadRequest(1, 0x0100, 1)).toEqual(hex('01 03 01 00 00 01 85 F6'));
        expect(buildReadRequest(1, 0x0101, 1)).toEqual(hex('01 03 01 01 00 01 D4 36'));
        expect(buildReadRequest(1, 0x0102, 1)).toEqual(hex('01 03 01 02 00 01 24 36'));
    });
    it('builds the UV sensor read request byte for byte', () => {
        expect(buildReadRequest(1, 0x0000, 1)).toEqual(hex('01 03 00 00 00 01 84 0A'));
    });
    it('accepts the CRCs of the datasheets\' write examples too', () => {
        expect(crcOk(hex('01 06 02 00 00 05 48 71'))).toBe(true);
        expect(crcOk(hex('05 06 02 01 00 01 19 F6'))).toBe(true);
        // The UV datasheet's own write examples print CRCs that are not the Modbus CRC (08 0B and DD C4 where 09 F7 and DC 38 are
        // right); its read example and reply are correct. njsPC never writes, so only the reads matter.
        expect(crcOk(hex('01 06 01 00 00 02 09 F7'))).toBe(true);
        expect(crcOk(hex('01 06 01 00 00 02 08 0B'))).toBe(false);
    });
    it('parses the datasheet replies', () => {
        expect(parseReadResponse(hex('01 03 02 02 F2 38 A1'), 1, 1)).toEqual({ ok: true, registers: [754] });
        expect(parseReadResponse(hex('01 03 02 02 EF F8 A8'), 1, 1)).toEqual({ ok: true, registers: [751] });
        const t = parseReadResponse(hex('01 03 02 01 2C B8 09'), 1, 1) as any;
        expect(decodeTemperature(t.registers[0]).value).toBe(30);
        expect(parseReadResponse(hex('01 03 02 00 50 B8 78'), 1, 1)).toEqual({ ok: true, registers: [80] });
    });
    it('rejects bad replies with a reason', () => {
        const good = hex('01 03 02 02 F2 38 A1');
        const badCrc = good.slice(); badCrc[6] ^= 1;
        expect(parseReadResponse(badCrc, 1, 1)).toMatchObject({ ok: false, error: 'crc' });
        expect(parseReadResponse(good, 2, 1)).toMatchObject({ ok: false, error: 'address' });
        expect(parseReadResponse(good, 1, 2)).toMatchObject({ ok: false, error: 'bytecount' });
        expect(parseReadResponse(good.slice(0, 4), 1, 1)).toMatchObject({ ok: false, error: 'short' });
        expect(parseReadResponse(buildExceptionResponse(47, 2), 47, 1)).toMatchObject({ ok: false, error: 'exception', code: 2 });
        expect(parseReadResponse(buildReadResponse(1, [5], 0x04), 1, 1)).toMatchObject({ ok: false, error: 'function' });
    });
    it('refuses requests it cannot send', () => {
        expect(() => buildReadRequest(0, 0, 1)).toThrow();
        expect(() => buildReadRequest(248, 0, 1)).toThrow();
        expect(() => buildReadRequest(1, 0, 0)).toThrow();
        expect(() => buildReadRequest(1, 0x10000, 1)).toThrow();
    });
    it('reads multi-register replies high byte first', () => {
        expect(parseReadResponse(buildReadResponse(47, [0x0102, 0xFFFF]), 47, 2)).toEqual({ ok: true, registers: [0x0102, 0xFFFF] });
        expect(toInt16(0xFF9C)).toBe(-100);
    });
});

describe('Scaling and plausibility', () => {
    it('UV in whole W/m2, 0-200', () => {
        expect(decodeUv(0)).toEqual({ ok: true, value: 0 });
        expect(decodeUv(200)).toEqual({ ok: true, value: 200 });
        expect(decodeUv(201).ok).toBe(false);
        expect(decodeUv(0xFFFF).ok).toBe(false);
    });
    it('distance in mm, outside the blind zone and the range', () => {
        expect(decodeDistance(754)).toEqual({ ok: true, value: 754 });
        expect(decodeDistance(0).ok).toBe(false);
        expect(decodeDistance(279).ok).toBe(false);
        expect(decodeDistance(280).ok).toBe(true);
        expect(decodeDistance(7501).ok).toBe(false);
        expect(decodeDistance(0xFFFF).ok).toBe(false);
    });
    it('temperature as signed tenths of a degree', () => {
        expect(decodeTemperature(0xFF9C).value).toBe(-10);
        expect(decodeTemperature(0x7FFF).ok).toBe(false);
    });
    it('level against the mark, + above it, and the mark set from a reading', () => {
        // The water 25.4 mm closer to the sensor than at the mark is 1 inch above it.
        expect(levelInUnits(574.6, 600, 'in')).toBeCloseTo(1, 3);
        expect(levelInUnits(625, 600, 'mm')).toBe(-25);
        const zero = zeroFromLevel(612, -0.5, 'in');
        expect(levelInUnits(612, zero, 'in')).toBeCloseTo(-0.5, 3);
        expect(zeroFromLevel(612, 3, 'mm')).toBe(615);
    });
});

// A transport that answers from a script: a frame, an error to throw, or a delay first.
class ScriptTransport implements ModbusTransport {
    public calls: ReadRequest[] = [];
    public active = 0;
    public maxActive = 0;
    constructor(public script: (n: number, req: ReadRequest) => number[] | Error, public delayMs = 0) { }
    async readAsync(req: ReadRequest): Promise<number[]> {
        this.calls.push(req);
        this.active++; this.maxActive = Math.max(this.maxActive, this.active);
        try {
            if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs));
            const r = this.script(this.calls.length, req);
            if (r instanceof Error) throw r;
            return r;
        } finally { this.active--; }
    }
}
const req: ReadRequest = { portId: 1, address: 47, start: 0, count: 1, timeoutMs: 50 };

describe('Retries, timeouts and the fault flag', () => {
    it('retries a timeout and returns the good reply', async () => {
        const t = new ScriptTransport(n => n === 1 ? new ModbusTimeoutError() : buildReadResponse(47, [80]));
        expect(await readWithRetries(t, req, 1)).toEqual({ ok: true, registers: [80], tries: 2 });
    });
    it('gives up after the retries with the reason, without throwing', async () => {
        const t = new ScriptTransport(() => new ModbusTimeoutError('no reply'));
        const r = await readWithRetries(t, req, 2);
        expect(r).toMatchObject({ ok: false, timeout: true, tries: 3, text: 'no reply' });
        expect(t.calls.length).toBe(3);
    });
    it('retries a corrupted reply but not an exception', async () => {
        const bad = buildReadResponse(47, [80]); bad[5] ^= 0xFF;
        const t1 = new ScriptTransport(n => n === 1 ? bad : buildReadResponse(47, [81]));
        expect(await readWithRetries(t1, req, 1)).toMatchObject({ ok: true, registers: [81], tries: 2 });
        const t2 = new ScriptTransport(() => buildExceptionResponse(47, 4));
        expect(await readWithRetries(t2, req, 3)).toMatchObject({ ok: false, tries: 1, timeout: false });
    });
    it('turns any transport error (port closed) into a result', async () => {
        const t = new ScriptTransport(() => new Error('RS485 port 1 is not open'));
        expect(await readWithRetries(t, req, 0)).toMatchObject({ ok: false, timeout: false, text: 'RS485 port 1 is not open' });
    });
    it('faults after faultAfter failed polls in a row and clears on the next good one', () => {
        const h = new SensorHealth(3);
        expect(h.failure('a')).toBe(false);
        expect(h.success()).toBe(false);
        expect(h.failure('a')).toBe(false);
        expect(h.failure('b')).toBe(false);
        expect(h.failure('c')).toBe(true);
        expect(h.faulted).toBe(true);
        expect(h.failure('d')).toBe(false);          // already faulted: no new change
        expect(h.lastError).toBe('d');
        expect(h.success()).toBe(true);
        expect(h.faulted).toBe(false);
        expect([h.okCount, h.errorCount, h.consecutiveFailures]).toEqual([2, 5, 0]);
    });
});

describe('One request at a time per port', () => {
    it('runs jobs one after another, keeps going after a job throws, and stops cleanly', async () => {
        const t = new ScriptTransport(() => buildReadResponse(47, [1]), 30);
        const runs: string[] = [];
        const errors: string[] = [];
        const p = new PortPoller(1, (k) => errors.push(k));
        p.add({ key: 'a', intervalMs: () => 100, run: async () => { runs.push('a'); await t.readAsync(req); } });
        p.add({ key: 'b', intervalMs: () => 100, run: async () => { runs.push('b'); await t.readAsync(req); } });
        p.add({ key: 'dead', intervalMs: () => 100, run: async () => { runs.push('dead'); throw new Error('boom'); } });
        p.start();
        await new Promise(r => setTimeout(r, 450));
        await p.stopAsync();
        expect(t.maxActive).toBe(1);
        expect(runs.filter(x => x === 'a').length).toBeGreaterThanOrEqual(2);
        expect(runs.filter(x => x === 'b').length).toBeGreaterThanOrEqual(2);
        expect(errors.length).toBeGreaterThanOrEqual(2);
        const n = runs.length;
        await new Promise(r => setTimeout(r, 200));
        expect(runs.length).toBe(n);
    });
    it('a sensor that never answers only delays the other by its timeout', async () => {
        const sim = new ModbusSimulator(() => 0.5);
        sim.add(1, { type: 'uv', address: 47 });
        const tr = new SimulatedTransport(sim, 0);
        const seen: string[] = [];
        const p = new PortPoller(1);
        p.add({ key: 'uv', intervalMs: () => 50, run: async () => { const r = await readWithRetries(tr, { ...req, address: 47 }, 0); seen.push(r.ok ? 'uv ok' : 'uv fail'); } });
        p.add({ key: 'dead', intervalMs: () => 50, run: async () => { const r = await readWithRetries(tr, { ...req, address: 9, timeoutMs: 60 }, 1); seen.push(r.ok ? 'dead ok' : 'dead fail'); } });
        p.start();
        await new Promise(r => setTimeout(r, 600));
        await p.stopAsync();
        expect(seen.filter(s => s === 'uv ok').length).toBeGreaterThanOrEqual(2);
        expect(seen).not.toContain('uv fail');
        expect(seen).toContain('dead fail');
    });
});

describe('Simulated responder', () => {
    it('answers UV and level reads with plausible values through the real frames', async () => {
        const noon = new Date(2026, 6, 1, 12, 0, 0).getTime();
        const sim = new ModbusSimulator(() => 0.5, () => noon);
        sim.add(1, { type: 'uv', address: 47, peakUv: 150 });
        sim.add(1, { type: 'level', address: 1, baseDistanceMm: 600, offsetMm: () => 6, noiseMm: 0 });
        const tr = new SimulatedTransport(sim, 0);
        const uv = await readWithRetries(tr, { ...req, address: 47, start: 0 }, 0) as any;
        expect(uv.ok).toBe(true);
        expect(decodeUv(uv.registers[0]).value).toBe(150);
        const lv = await readWithRetries(tr, { ...req, address: 1, start: 0x0100 }, 0) as any;
        expect(lv.registers[0]).toBe(594);
        const tp = await readWithRetries(tr, { ...req, address: 1, start: 0x0102 }, 0) as any;
        expect(decodeTemperature(tp.registers[0]).value).toBe(25);
        const bad = await readWithRetries(tr, { ...req, address: 47, start: 0x0005 }, 0);
        expect(bad).toMatchObject({ ok: false, timeout: false });       // illegal data address exception
    });
    it('can drop and corrupt replies on purpose', async () => {
        const sim = new ModbusSimulator(() => 0.01);
        sim.add(1, { type: 'uv', address: 47 });
        const tr = new SimulatedTransport(sim, 0);
        sim.faults = { timeoutRate: 1 };
        expect(await readWithRetries(tr, { ...req, timeoutMs: 20 }, 1)).toMatchObject({ ok: false, timeout: true, tries: 2 });
        sim.faults = { crcRate: 1 };
        expect(await readWithRetries(tr, req, 0)).toMatchObject({ ok: false, text: 'reply CRC does not match' });
    });
});

describe('Header detection on the port', () => {
    const polled = (port: number, addr: number) => port === 3 && (addr === 47 || addr === 1);
    // A Nixie system with no pumps: the Neptune header test would claim any Modbus reply there, so this also checks the order.
    (sys as any).modbusSensors = { isPolled: polled };
    Object.defineProperty(sys, 'controllerType', { get: () => 'nixie', configurable: true });
    (sys as any).pumps = { length: 0, find: () => undefined, getItemByIndex: () => undefined };
    (sys as any).board = { valueMaps: { pumpTypes: { getValue: () => 99, getName: () => 'none' } } };
    it('takes a sensor reply on its own port as a Modbus sensor message', () => {
        const msg = new Inbound();
        msg.portId = 3;
        const bytes = hex('01 03 02 02 F2 38 A1');
        const ndx = msg.readPacket(bytes);
        expect(msg.protocol).toBe(Protocol.ModbusSensor);
        expect(msg.isComplete).toBe(true);
        expect(msg.isValid).toBe(true);
        expect(ndx).toBe(bytes.length);
        expect(msg.header.concat(msg.payload, msg.term)).toEqual(bytes);
    });
    it('waits for the rest of a reply that arrives in pieces', () => {
        const msg = new Inbound();
        msg.portId = 3;
        const bytes = hex('2F 03 02 00 50');
        msg.readPacket(bytes);
        expect(msg.isComplete).toBe(false);
        const all = buildReadResponse(47, [80]);
        const msg2 = new Inbound();
        msg2.portId = 3;
        msg2.readPacket(all);
        expect(msg2.protocol).toBe(Protocol.ModbusSensor);
        expect(msg2.isComplete).toBe(true);
    });
    it('takes an exception reply', () => {
        const msg = new Inbound();
        msg.portId = 3;
        msg.readPacket(buildExceptionResponse(47, 2));
        expect(msg.protocol).toBe(Protocol.ModbusSensor);
        expect(msg.isComplete).toBe(true);
        expect(msg.isValid).toBe(true);
    });
    it('leaves the same bytes alone on another port or from an address not polled', () => {
        const a = new Inbound(); a.portId = 0; a.readPacket(hex('01 03 02 02 F2 38 A1'));
        expect(a.protocol).not.toBe(Protocol.ModbusSensor);
        const b = new Inbound(); b.portId = 3; b.readPacket(buildReadResponse(5, [1]));
        expect(b.protocol).not.toBe(Protocol.ModbusSensor);
    });
    it('does not take our own request echoed back as a reply', () => {
        const m = new Inbound(); m.portId = 3; m.readPacket(buildReadRequest(47, 0, 1));
        expect(m.protocol).not.toBe(Protocol.ModbusSensor);
        const n = new Inbound(); n.portId = 3; n.readPacket(buildReadRequest(1, 0x0100, 1));
        expect(n.protocol).not.toBe(Protocol.ModbusSensor);
    });
});

describe('Level analysis', () => {
    it('signs the equipment by pump relays or on/off and valve positions, never speed', () => {
        expect(signatureOf({ pumps: [{ id: 2, isOn: true }, { id: 1, relay: 1 }], valves: [{ id: 1, isDiverted: true }] })).toBe('p1r1 p2on v1d1');
        expect(signatureOf({ pumps: [{ id: 1, relay: 0 }], valves: [], circuits: [{ id: 6, isOn: false }] })).toBe('p1r0 c6off');
    });
    // Readings every minute; each segment [sig, minutes, levelMm].
    const build = (segs: [string, number, number][], t0 = 0) => {
        const out: LevelReading[] = [];
        let t = t0;
        for (const [sig, mins, mm] of segs) {
            const since = t;
            for (let i = 0; i < mins; i++) { out.push({ t: t, mm: mm + (i < 5 ? 4 : 0), sig: sig, since: since }); t += MIN; }
        }
        return out;
    };
    const opts = { settleMs: 10 * MIN, windowMs: 15 * MIN, minReadings: 3, maxGapMs: 5 * MIN };
    it('measures the step each change makes once the water has settled', () => {
        const rs = build([['off', 40, 0], ['low', 40, -6], ['low+solar', 40, -9], ['off', 40, 0]]);
        const st = transitions(rs, opts);
        expect(st.map(s => [s.from, s.to, s.deltaMm])).toEqual([['off', 'low', -6], ['low', 'low+solar', -3], ['low+solar', 'off', 9]]);
    });
    it('gives no step for a change that did not hold long enough or after a gap', () => {
        const short = build([['off', 40, 0], ['low', 12, -6], ['off', 40, 0]]);
        expect(transitions(short, opts).length).toBe(0);
        const a = build([['off', 40, 0]]), b = build([['low', 40, -6]], 50 * MIN);
        expect(transitions(a.concat(b), opts).length).toBe(0);
    });
    it('offsets from the reference, through another state when needed', () => {
        const steps = [
            { t: 1, from: 'off', to: 'low', deltaMm: -6, nBefore: 9, nAfter: 9 },
            { t: 2, from: 'low', to: 'off', deltaMm: 5, nBefore: 9, nAfter: 9 },
            { t: 3, from: 'off', to: 'low', deltaMm: -7, nBefore: 9, nAfter: 9 },
            { t: 4, from: 'low', to: 'low+solar', deltaMm: -3, nBefore: 9, nAfter: 9 },
        ];
        const o = offsets(steps, 'off');
        expect(o.off.offsetMm).toBe(0);
        expect(o.low.offsetMm).toBe(-6);
        expect(o['low+solar']).toEqual({ offsetMm: -9, n: 1, via: 'low' });
        expect(offsets(steps, 'high')).toEqual({ high: { offsetMm: 0, n: 0 } });
        // A system with no pumps or valves signs every reading '': still a reference, with offset 0.
        expect(offsets([], '')).toEqual({ '': { offsetMm: 0, n: 0 } });
        expect(offsets(steps, undefined)).toEqual({});
    });
    it('summarises a scheduled reading and corrects it to the reference', () => {
        const s = summarizeSession(100, 'low', [-6, -7, -5, -6, -6], { offsetMm: -6, n: 3 }, 'off');
        expect(s).toMatchObject({ n: 5, mm: -6, minMm: -7, maxMm: -5, offsetMm: -6, refMm: 0, ref: 'off' });
        expect(commonSignature(build([['a', 3, 0], ['b', 5, 0]]))).toBe('b');
    });
    it('schedule times, in local time', () => {
        expect(parseTimes(['15:00', '3:05', 'x', '25:00', '03:05'])).toEqual([185, 900]);
        const now = new Date(2026, 11, 6, 14, 0, 0).getTime();
        expect(nextScheduled(now, [185, 900])).toBe(new Date(2026, 11, 6, 15, 0, 0).getTime());
        expect(nextScheduled(new Date(2026, 11, 6, 16, 0, 0).getTime(), [185, 900])).toBe(new Date(2026, 11, 7, 3, 5, 0).getTime());
        expect(nextScheduled(now, [])).toBeUndefined();
    });
});

describe('History files and averages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'njspc-modbus-'));
    afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    it('appends by month, reads a range back including unwritten lines, and drops old months', async () => {
        const log = new SensorLog(dir, 'uv-1', () => 60);
        const nov = new Date(2026, 10, 30, 23, 0).getTime(), dec = new Date(2026, 11, 1, 1, 0).getTime();
        log.append({ t: nov, v: 10 });
        log.append({ t: dec, v: 20 });
        await log.flushAsync();
        expect(fs.existsSync(path.join(dir, 'uv-1-2026-11.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'uv-1-2026-12.jsonl'))).toBe(true);
        log.append({ t: dec + 1000, v: 30 });
        expect((await log.readAsync(nov, dec + 1000)).map(r => r.v)).toEqual([10, 20, 30]);
        expect((await log.readAsync(dec, dec)).map(r => r.v)).toEqual([20]);
        expect(await log.pruneAsync(new Date(2027, 1, 15).getTime())).toEqual(['uv-1-2026-11.jsonl']);
    });
    it('keeps lines it could not write', async () => {
        const blocker = path.join(dir, 'file');
        fs.writeFileSync(blocker, 'x');
        const errs: string[] = [];
        const log = new SensorLog(path.join(blocker, 'sub'), 'lv', () => 0, m => errs.push(m));
        log.append({ t: Date.now(), d: 600 });
        await log.flushAsync();
        expect(errs.length).toBe(1);
        expect(log.pendingCount).toBe(1);
    });
    it('averages over the window and summarises an hour of UV', () => {
        const m = new RollingMean(20 * MIN);
        m.push(0, 100); m.push(10 * MIN, 50); m.push(25 * MIN, 30);
        expect(m.mean(25 * MIN)).toBe(40);       // the first reading has left the window
        expect(m.mean(60 * MIN)).toBeUndefined();
        expect(uvHourOf(0, [100, 50, 30])).toEqual({ t: 0, n: 3, mean: 60, max: 100, whm2: 60 });
    });
});
