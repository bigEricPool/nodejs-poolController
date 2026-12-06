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
// Reads a Modbus sensor through njsPC's own RS485 port queue (the primary port or an auxiliary one): an Outbound message of the ModbusSensor
// protocol, matched to its reply by address and function code. The port's queue handles the write and the reply wait; retries are left to
// the poller so every transport behaves the same.
import { conn } from '../comms/Comms';
import { Outbound, Protocol } from '../comms/messages/Messages';
import { FC_READ_HOLDING } from './ModbusFrame';
import { ModbusTimeoutError, ModbusTransport, ReadRequest } from './ModbusPoller';

export class PortTransport implements ModbusTransport {
    public async readAsync(req: ReadRequest): Promise<number[]> {
        if (!conn.isPortEnabled(req.portId)) throw new Error(`RS485 port ${req.portId} is not open`);
        const out = Outbound.create({
            portId: req.portId,
            protocol: Protocol.ModbusSensor,
            dest: req.address,
            action: FC_READ_HOLDING,
            payload: [(req.start >> 8) & 0xFF, req.start & 0xFF, (req.count >> 8) & 0xFF, req.count & 0xFF],
            retries: 0,
            response: true,
            timeout: req.timeoutMs
        });
        try { await out.sendAsync(); }
        catch (err) {
            const text = err && err.message ? err.message : String(err);
            throw /aborted after|timed out|response/i.test(text) ? new ModbusTimeoutError(`no reply from address ${req.address} in ${req.timeoutMs} ms`) : new Error(text);
        }
        const msg = out.response ? out.response.message : undefined;
        if (!msg) throw new ModbusTimeoutError(`no reply from address ${req.address}${conn.findPortById(req.portId)?.mock ? ' (mock port)' : ''}`);
        return msg.header.concat(msg.payload, msg.term);
    }
}
