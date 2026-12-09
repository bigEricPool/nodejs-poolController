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

// "Include data logs" in a backup (option dataLogs, off by default): the log files njsPC keeps in its data folder, which cannot be rebuilt once lost,
// go into the backup zip under njsPC/data-logs/, and a restore that asks for them (its own dataLogs option) writes them back.
//   data logs = every *.jsonl file in data/ and its folders (data/systemStatus/<month>.jsonl among them), and every file under the folders in
//   DATA_LOG_DIRS (data/weather: the weather month files).
// Files another part of the backup already carries (a plugin's declared files) are left out. poolConfig.json and poolState.json are not logs.
// A restore writes only paths that fit the same rule (no other file can be put into the data folder from a zip), each through a temporary file,
// and replaces the file there: the log as it was at the backup.
import * as fs from 'fs';
import * as path from 'path';

export const DATA_LOGS_ZIP_DIR = 'njsPC/data-logs';
export const DATA_LOG_DIRS = ['weather'];

// Whether a path relative to the data folder (with / between folders) is a data log.
export function isDataLogPath(rel: string): boolean {
    if (typeof rel !== 'string' || !rel || rel.indexOf('\\') >= 0 || rel.startsWith('/') || rel.split('/').some(p => p === '' || p === '.' || p === '..')) return false;
    return /\.jsonl$/i.test(rel) || DATA_LOG_DIRS.indexOf(rel.split('/')[0]) >= 0 && rel.indexOf('/') > 0;
}

// The data logs in `dataDir` (relative paths, / between folders, sorted), without the names in `exclude`.
export function dataLogFiles(dataDir: string, exclude: string[] = []): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
        const abs = path.join(dataDir, rel);
        let entries: fs.Dirent[] = [];
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (err) { return; }
        for (const e of entries) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(r);
            else if (e.isFile() && isDataLogPath(r) && exclude.indexOf(r) < 0) out.push(r);
        }
    };
    walk('');
    return out.sort();
}

// Adds the data logs to a jszip; returns the paths added and their total size in bytes.
export function addDataLogs(zip: any, dataDir: string, exclude: string[] = []): { files: string[]; bytes: number; errors: string[] } {
    const res = { files: [] as string[], bytes: 0, errors: [] as string[] };
    for (const rel of dataLogFiles(dataDir, exclude)) {
        try {
            const buf = fs.readFileSync(path.join(dataDir, ...rel.split('/')));
            zip.file(`${DATA_LOGS_ZIP_DIR}/${rel}`, buf, { compression: 'DEFLATE' });   // logs compress well; the rest of the zip is as it was
            res.files.push(rel);
            res.bytes += buf.length;
        }
        catch (err) { res.errors.push(`${rel}: ${err && err.message}`); }
    }
    return res;
}

// Writes back the data logs a backup holds (the paths its options list, found in the zip).
export async function restoreDataLogs(zip: any, dataDir: string, files: string[]): Promise<{ restored: string[]; errors: string[] }> {
    const res = { restored: [] as string[], errors: [] as string[] };
    for (const rel of Array.isArray(files) ? files : []) {
        if (!isDataLogPath(rel)) { res.errors.push(`${rel}: not a data log; not restored`); continue; }
        const f = zip.file(`${DATA_LOGS_ZIP_DIR}/${rel}`);
        if (!f) { res.errors.push(`${rel}: not in the backup`); continue; }
        try {
            const buf: Buffer = await f.async('nodebuffer');
            const target = path.join(dataDir, ...rel.split('/'));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target + '.restore-tmp', buf);
            fs.renameSync(target + '.restore-tmp', target);
            res.restored.push(rel);
        }
        catch (err) { res.errors.push(`${rel}: ${err && err.message}`); }
    }
    return res;
}
