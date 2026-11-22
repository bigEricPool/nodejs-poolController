#!/usr/bin/env python3
"""Fills data/sensorHistoryHourly.jsonl for the time before njsPC recorded the solar temperature sensor, from the solar logs.

The solar logs (logs/solarLog*.log) name the solar temperature sensor's reading on most lines while solar is judged ("... solar 83.7 ...").
Those readings are averaged by hour, the same shape controller/SensorHistory.ts writes: { t: the hour's start (ms), n: readings, solar: mean,
solarHi: highest } in F. The logs have no air sensor reading, so these hours have no `air`; the bench then uses the station's air.
A reading outside -40 to 200 F (an unplugged sensor reads about -1,931) is left out. Times in the logs are local time on this machine.

Run it from the njsPC folder. It changes nothing unless --write is given:
    python3 tools/sensor_history_backfill.py             prints what it would add, by day
    python3 tools/sensor_history_backfill.py --write     adds it, once; njsPC's bench reads it after its next restart

Only hours before the file's first hour are added, so njsPC's own readings are never changed or counted twice, and a second run adds nothing.
--write waits out the first two minutes of an hour, when njsPC adds its line for the hour before.
"""
import argparse
import glob
import json
import os
import re
import sys
import time
from datetime import datetime

HOUR_MS = 3600 * 1000
LINE = re.compile(r'^\[(\d\d)/(\d\d)/(\d{4}), (\d\d):(\d\d):(\d\d)\].*?\bsolar (-?\d+(?:\.\d+)?)')


def readings(log_dir):
    seen = {}
    for f in sorted(glob.glob(os.path.join(log_dir, 'solarLog*.log'))):
        with open(f, encoding='utf8', errors='replace') as fh:
            for line in fh:
                m = LINE.match(line)
                if not m:
                    continue
                v = float(m.group(7))
                if not (-40 < v < 200):
                    continue
                d, mo, y, h, mi, s = (int(m.group(k)) for k in range(1, 7))
                t = int(datetime(y, mo, d, h, mi, s).timestamp() * 1000)
                seen[t] = v          # several lines of one moment repeat one reading
    return sorted(seen.items())


def hours(points):
    by = {}
    for t, v in points:
        start = t // HOUR_MS * HOUR_MS
        by.setdefault(start, []).append(v)
    out = []
    for start in sorted(by):
        vs = by[start]
        out.append({'t': start, 'n': len(vs), 'solar': round(sum(vs) / len(vs), 2), 'solarHi': max(vs)})
    return out


def read_file(path):
    rows = []
    if os.path.exists(path):
        with open(path, encoding='utf8') as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and isinstance(r.get('t'), (int, float)):
                    rows.append(r)
    return rows


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--logs', default='logs', help='the folder with solarLog*.log (default: logs)')
    ap.add_argument('--file', default=os.path.join('data', 'sensorHistoryHourly.jsonl'), help='the hourly sensor file (default: data/sensorHistoryHourly.jsonl)')
    ap.add_argument('--write', action='store_true', help='add the hours to the file')
    a = ap.parse_args()

    existing = read_file(a.file)
    first = min((r['t'] for r in existing), default=None)
    made = [h for h in hours(readings(a.logs)) if first is None or h['t'] < first]
    if not made:
        print('Nothing to add' + (' (the file already starts at ' + datetime.fromtimestamp(first / 1000).strftime('%Y-%m-%d %H:%M') + ')' if first else ' (no solar readings in the logs)') + '.')
        return 0
    by_day = {}
    for h in made:
        day = datetime.fromtimestamp(h['t'] / 1000).strftime('%Y-%m-%d')
        by_day[day] = by_day.get(day, 0) + 1
    print('Hours to add: %d, %s to %s' % (len(made), datetime.fromtimestamp(made[0]['t'] / 1000).strftime('%Y-%m-%d %H:%M'),
                                            datetime.fromtimestamp(made[-1]['t'] / 1000).strftime('%Y-%m-%d %H:%M')))
    print('By day: ' + ' '.join('%s:%d' % (d[5:], n) for d, n in sorted(by_day.items())))
    print('The file has %d hours of njsPC\'s own' % len(existing) + (', from ' + datetime.fromtimestamp(first / 1000).strftime('%Y-%m-%d %H:%M') if first else '') + '.')
    if not a.write:
        print('Nothing was changed. Run again with --write to add them.')
        return 0
    while datetime.now().minute < 2:
        time.sleep(10)
    existing = read_file(a.file)          # read again just before writing
    first = min((r['t'] for r in existing), default=None)
    rows = [h for h in made if first is None or h['t'] < first] + sorted(existing, key=lambda r: r['t'])
    os.makedirs(os.path.dirname(a.file) or '.', exist_ok=True)
    tmp = a.file + '.tmp'
    with open(tmp, 'w', encoding='utf8') as fh:
        for r in rows:
            fh.write(json.dumps(r, separators=(',', ':')) + '\n')
    os.replace(tmp, a.file)
    print('Added %d hours to %s. njsPC\'s bench reads them after its next restart.' % (len(rows) - len(existing), a.file))
    return 0


if __name__ == '__main__':
    sys.exit(main())
