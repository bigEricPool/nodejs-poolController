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
// Routes for the Modbus sensors (called from web/Server.ts beside ConfigRoute and StateRoute, so the /config write check applies).
//   GET    /config/modbusSensors                       sensors, types, RS485 ports
//   PUT    /config/modbusSensor                        add (no id) or change a sensor
//   DELETE /config/modbusSensor                        { id }
//   GET    /state/modbusSensors                        latest readings
//   GET    /state/modbusSensor/:id/history?kind=&from=&to=   raw | hourly (uv) | sessions | transitions (level); from/to ms or ISO, default the last day
//   GET    /state/modbusSensor/:id/offsets             level: reference signature and each signature's offset
//   PUT    /state/modbusSensor/:id/levelMark           { level }: the current reading is `level` against your mark
//   PUT    /state/modbusSensor/:id/session             level: take a scheduled reading now
import * as express from 'express';
import { state } from '../State';
import { ServiceParameterError } from '../Errors';
import { modbusSensors } from './ModbusSensors';

const time = (v: any, def: number) => {
    if (typeof v === 'undefined' || v === '') return def;
    const n = Number(v);
    if (isFinite(n)) return n;
    const d = Date.parse(String(v));
    return isNaN(d) ? def : d;
};
const idOf = (req: express.Request, route: string) => {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) throw new ServiceParameterError(`Sensor id not supplied`, route, 'id', req.params.id);
    return id;
};

export class ModbusSensorRoute {
    public static initRoutes(app: express.Application) {
        app.get('/config/modbusSensors', (req, res, next) => {
            try { return res.status(200).send(modbusSensors.getOptions()); } catch (err) { next(err); }
        });
        app.put('/config/modbusSensor', async (req, res, next) => {
            try { const s = await modbusSensors.setSensorAsync(req.body); return res.status(200).send(s.get(true)); } catch (err) { next(err); }
        });
        app.delete('/config/modbusSensor', async (req, res, next) => {
            try { const s = await modbusSensors.deleteSensorAsync(req.body); return res.status(200).send(s.get(true)); } catch (err) { next(err); }
        });
        app.get('/state/modbusSensors', (req, res, next) => {
            try { return res.status(200).send(state.modbusSensors.getExtended()); } catch (err) { next(err); }
        });
        app.get('/state/modbusSensor/:id/history', async (req, res, next) => {
            try {
                const id = idOf(req, '/state/modbusSensor/:id/history');
                const to = time(req.query.to, Date.now()), from = time(req.query.from, to - 86400000);
                return res.status(200).send(await modbusSensors.historyAsync(id, String(req.query.kind || 'raw'), from, to));
            } catch (err) { next(err); }
        });
        app.get('/state/modbusSensor/:id/offsets', (req, res, next) => {
            try { return res.status(200).send(modbusSensors.offsetsOf(idOf(req, '/state/modbusSensor/:id/offsets'))); } catch (err) { next(err); }
        });
        app.put('/state/modbusSensor/:id/levelMark', async (req, res, next) => {
            try {
                const id = idOf(req, '/state/modbusSensor/:id/levelMark');
                const level = Number(req.body && req.body.level);
                if (!isFinite(level)) throw new ServiceParameterError(`level not supplied`, '/state/modbusSensor/:id/levelMark', 'level', req.body && req.body.level);
                const s = await modbusSensors.setLevelMarkAsync(id, level);
                return res.status(200).send(s.get(true));
            } catch (err) { next(err); }
        });
        app.put('/state/modbusSensor/:id/session', (req, res, next) => {
            try { modbusSensors.startSession(idOf(req, '/state/modbusSensor/:id/session')); return res.status(200).send({ started: true }); } catch (err) { next(err); }
        });
    }
}
