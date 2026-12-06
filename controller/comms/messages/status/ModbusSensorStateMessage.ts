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
// Replies from Modbus sensors (controller/modbusSensors). A reply is matched to the read that asked for it by the port queue, and the poller
// decodes it from there, because only the request says which registers the data holds. So a reply reaching this router was either already
// handed to its request or came too late for it; it is only noted.
import { logger } from '../../../../logger/Logger';
import { Inbound } from '../Messages';

export class ModbusSensorStateMessage {
    public static process(msg: Inbound) {
        logger.silly(`Modbus sensor reply port ${msg.portId} address ${msg.dest}: ${msg.toShortPacket()}`);
        msg.isProcessed = true;
    }
}
