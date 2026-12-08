/*  nodejs-poolController.  An application to control pool equipment.
Copyright (C) 2016, 2017, 2018, 2019, 2020, 2021, 2022.  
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
// add source map support for .js to .ts files
//require('source-map-support').install();
import 'source-map-support/register';

import { logger } from "./logger/Logger";
import { config } from "./config/Config";
import { conn } from "./controller/comms/Comms";
import { sys } from "./controller/Equipment";

import { state } from "./controller/State";
import { webApp, REMInterfaceServer } from "./web/Server";
import * as readline from 'readline';
import { sl } from './controller/comms/ScreenLogic'
import { startChlorinatorLog, stopChlorinatorLog } from './controller/ChlorinatorLogService';
import { startPoolMathSync, stopPoolMathSync } from './controller/PoolMathSync';
import { startPoolMathSwgLog, stopPoolMathSwgLog } from './controller/PoolMathSwgLogService';
import { poolAssistHost, registerNjsCapabilities, setPoolAssistSources } from "./controller/plugins/PoolAssist";
import { modbusSensors } from './controller/modbusSensors/ModbusSensors';
import { weatherHistory } from './controller/WeatherHistory';
import { setConditionRemServers, startConditionsLog, stopConditionsLog } from './controller/ConditionSample';

export async function initAsync() {
    try {
        await config.init();
        await logger.init();
        await sys.init();
        await state.init();
        await webApp.init();
        await conn.initAsync();
        await sys.start();
        startChlorinatorLog();
        // the conditions log: every model input and the states that give it its meaning (SensorHistory.ts), with REM's connection
        setConditionRemServers(() => webApp.findServersByType('rem').map(s => ({ name: s.name, isConnected: s.isConnected })));
        startConditionsLog();
        startPoolMathSync();
        startPoolMathSwgLog();
        // the Pool Assist plugin (the SWG Assist Model Bench): after pool control is up, and not waited for
        // njsPC's sources, its built-in projection and SWG Assist, in the capability registry the plugins read (design section 14)
        registerNjsCapabilities();
        void poolAssistHost.loadAtStartup();
        await modbusSensors.initAsync();
        // the pool UV and level sensors in the weather log's hours and summary, and the level for the Pool Assist plugin (source.level.daily)
        weatherHistory.setPoolSensors(modbusSensors);
        setPoolAssistSources({
            levelReady: () => { const s = modbusSensors.firstOfType('level'); return !s ? 'no level sensor' : typeof s.zeroDistanceMm !== 'number' ? 'the level sensor has no mark set' : true; },
            levelDaily: (a, b) => modbusSensors.dailyLevels(a, b),
            levelHours: (a, b) => modbusSensors.levelHours(a, b)
        });
        await webApp.initAutoBackup();
        await sl.openAsync();
    } catch (err) { console.log(`Error Initializing nodejs-PoolController ${err.message}`);  }
}

export async function startPacketCapture(bResetLogs: boolean) {
    try {
        let log = config.getSection('log');
        log.app.captureForReplay = true;
        config.setSection('log', log);
        logger.startCaptureForReplay(bResetLogs);
        if (bResetLogs){
            await sys.resetSystemAsync();
        }
        
        // Start packet capture on the REM server
        await REMInterfaceServer.startPacketCaptureOnRemServer();
    }
    catch (err) {
        console.error(`Error starting replay: ${ err.message }`);
    }
}
export async function stopPacketCaptureAsync() {
    let log = config.getSection('log');
    log.app.captureForReplay = false;
    config.setSection('log', log);
    
    // Stop packet capture on the REM server and collect its logs
    let remLogs = await REMInterfaceServer.stopPacketCaptureOnRemServer();
    
    // Pass REM logs to the logger for inclusion in the backup
    return logger.stopCaptureForReplayAsync(remLogs);
}
let _stopPromise: Promise<void> = null;
export function stopAsync(): Promise<void> {
    // Signals can arrive more than once (SIGINT + SIGTERM, repeated Ctrl+C); only run shutdown once.
    if (_stopPromise) {
        console.log('Shutdown already in progress');
        return _stopPromise;
    }
    _stopPromise = stopProcessesAsync();
    return _stopPromise;
}
async function stopProcessesAsync(): Promise<void> {
    try {
        console.log('Shutting down open processes');
        await webApp.stopAutoBackup();
        await poolAssistHost.unload('njsPC stopping');
        stopPoolMathSwgLog();
        stopPoolMathSync();
        stopChlorinatorLog();
        stopConditionsLog();
        await modbusSensors.stopAsync();
        await sys.stopAsync();
        await state.stopAsync();
        await conn.stopAsync();
        await sl.closeAsync();
        await webApp.stopAsync();
        await config.updateAsync();
        await logger.stopAsync();
        // RKS: Uncomment below to see the shutdown process
        //await new Promise<void>((resolve, reject) => { setTimeout(() => { resolve(); }, 20000); });
    }
    catch (err) {
        console.error(`Error stopping processes: ${ err.message }`);
    }
    finally {
        process.exit();
    }
}
if (process.platform === 'win32') {
    let rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('SIGINT', async function () {
        try { await stopAsync(); } catch (err) { console.log(`Error shutting down processes ${err.message}`); }
    });
}
else {
    process.stdin.resume();
    const onStopSignal = async function () {
        try { return await stopAsync(); } catch (err) { console.log(`Error shutting down processes ${err.message}`); }
    };
    process.on('SIGINT', onStopSignal);
    // systemd, Docker, and pm2 stop the process with SIGTERM.
    process.on('SIGTERM', onStopSignal);
}
if (typeof process === 'object') {
    process.on('unhandledRejection', (error: Error, promise) => {
        console.group('unhandled rejection');
        console.error("== Node detected an unhandled rejection! ==");
        console.error(error.message);
        console.error(error.stack);
        console.groupEnd();
    });
}
( async () => { await initAsync() })();