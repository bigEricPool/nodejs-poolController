// "Include data logs" in a backup (web/BackupDataLogs.ts): the logs in data/ (*.jsonl and the weather month files) go into the zip and come back
// out byte for byte on a restore; a plugin's declared files, the config and state files and anything outside the rule stay out, both ways.
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { addDataLogs, dataLogFiles, DATA_LOGS_ZIP_DIR, isDataLogPath, restoreDataLogs } from '../../web/BackupDataLogs';
const JSZip = require('jszip');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'datalogs-'));
const write = (dir: string, rel: string, text: string) => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
// a data folder as njsPC keeps it
function dataFolder(): string {
    const d = tmp();
    const line = (i: number) => JSON.stringify({ t: 1764590400000 + i * 3600000, v: 2, n: 360, temps: { air: { n: 360, avg: 61.2, min: 60, max: 63 } } });
    write(d, 'sensorHistoryHourly.jsonl', Array.from({ length: 2000 }, (_, i) => line(i)).join('\n') + '\n');
    write(d, 'conditionEvents.jsonl', '{"t":"2026-12-01T10:00:00.000Z","v":2,"ev":"start"}\n');
    write(d, 'chlorinatorPowerLog.jsonl', '{"t":"2026-12-01T10:00:00.000Z","id":1,"on":true}\n');
    write(d, 'weather/KXYZ1_e/2026-11.json', JSON.stringify({ hours: [{ t: 1, temp: 60 }] }));
    write(d, 'weather/KXYZ1_e/fine-2026-11.json', JSON.stringify({ fine: [] }));
    write(d, 'autoSwgBenchFc.jsonl', '{"plugin":true}\n');   // a plugin's declared file: the plugin's part of the backup carries it
    write(d, 'poolConfig.json', '{}');
    write(d, 'poolState.json', '{}');
    write(d, 'sensorHistoryHour.partial.json', '{}');
    write(d, 'systemStatus/x.json', '{}');
    write(d, 'systemStatus/2026-11.jsonl', '{"heap":1}\n');
    return d;
}

describe('include data logs', () => {
    it('picks the *.jsonl files and the weather month files, less the excluded ones', () => {
        const d = dataFolder();
        expect(dataLogFiles(d, ['autoSwgBenchFc.jsonl'])).toEqual([
            'chlorinatorPowerLog.jsonl', 'conditionEvents.jsonl', 'sensorHistoryHourly.jsonl', 'systemStatus/2026-11.jsonl', 'weather/KXYZ1_e/2026-11.json', 'weather/KXYZ1_e/fine-2026-11.json'
        ]);
        expect(dataLogFiles(path.join(d, 'none'))).toEqual([]);
    });
    it('accepts only paths that fit the rule', () => {
        for (const ok of ['a.jsonl', 'weather/S_e/2026-11.json', 'systemStatus/2026-11.jsonl']) expect(isDataLogPath(ok)).toBe(true);
        for (const bad of ['poolConfig.json', '../a.jsonl', 'weather/../poolConfig.json', '/a.jsonl', 'systemStatus/x.json', 'weather\\x.json', 'weather', 'a/b.json', '', 'weather//x']) expect(isDataLogPath(bad)).toBe(false);
    });
    it('round trip: backup, then restore into a copy, gives the same bytes; nothing else is written', async () => {
        const d = dataFolder();
        const zip = new JSZip();
        zip.file('options.json', '{}');
        const added = addDataLogs(zip, d, ['autoSwgBenchFc.jsonl']);
        expect(added.errors).toEqual([]);
        expect(added.files.length).toBe(6);
        expect(added.bytes).toBe(added.files.reduce((s, f) => s + fs.statSync(path.join(d, ...f.split('/'))).size, 0));
        const buf: Buffer = await zip.generateAsync({ type: 'nodebuffer' });
        expect(buf.length).toBeLessThan(added.bytes / 5);   // the logs are compressed
        // restore into a folder that has older copies of two logs and a config that must stay
        const r = tmp();
        write(r, 'sensorHistoryHourly.jsonl', 'older\n');
        write(r, 'weather/KXYZ1_e/2026-11.json', 'older');
        write(r, 'poolConfig.json', '{"keep":true}');
        const back = await JSZip.loadAsync(buf);
        // the backup lists one more path than it holds, and one that is not a data log (a crafted zip)
        back.file(`${DATA_LOGS_ZIP_DIR}/../poolConfig.json`, '{"evil":true}');
        const res = await restoreDataLogs(back, r, added.files.concat(['missing.jsonl', '../poolConfig.json']));
        expect(res.restored).toEqual(added.files);
        expect(res.errors).toEqual(['missing.jsonl: not in the backup', '../poolConfig.json: not a data log; not restored']);
        for (const f of added.files) expect(fs.readFileSync(path.join(r, ...f.split('/')))).toEqual(fs.readFileSync(path.join(d, ...f.split('/'))));
        expect(fs.readFileSync(path.join(r, 'poolConfig.json'), 'utf8')).toBe('{"keep":true}');
        expect(fs.existsSync(path.join(r, 'autoSwgBenchFc.jsonl'))).toBe(false);
        expect(fs.readdirSync(r).filter(f => f.endsWith('.restore-tmp'))).toEqual([]);
    });
});
