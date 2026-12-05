# Pi setup

Files installed by hand on the pool Pi (outside njsPC, dashPanel and REM), kept here so they are versioned and can be restored. Nothing in this folder is built or deployed by the build check; copying a file onto the Pi is a manual step, done only on the owner's yes.

| Folder | Installed at | What it does |
|---|---|---|
| `watchdog/` | `/usr/local/bin/pool-watchdog.sh`, `/etc/systemd/system/pool-watchdog.service`, `/etc/systemd/system/pool-watchdog.timer` | Network and app watchdog, run every minute by the timer. |
| `journald/` | `/etc/systemd/journald.conf.d/persistent.conf` | Keeps the system journal on the SD card, capped at 500 MB. |
| `cloudflared/` | `/etc/systemd/system/cloudflared.service` (record only), `/etc/systemd/system/cloudflared.service.d/restart-backoff.conf` | The Cloudflare tunnel's unit as `cloudflared service install` wrote it, and a drop-in that backs off its restarts. The token in `/etc/cloudflared/token` is not kept here. |

The hardware watchdog (BCM2835, 60 s, fed by systemd) is set in `/etc/systemd/system.conf` and is not part of this folder.

## watchdog

Every minute, as root:

- **Network:** pings the default gateway. After 15 minutes with no reply it restarts networking (NetworkManager, or dhcpcd and wlan0), then again every 30 minutes. After 180 minutes it reboots the Pi, at most `REBOOT_MAX` times (1) per outage. The reboot count is kept in `/var/lib/pool-watchdog/reboots`, which survives the reboot (the minute counters in `/run/pool-watchdog` do not), and is cleared as soon as the gateway answers again. Once the limit is reached, the network restarts carry on every 30 minutes, but the Pi is not rebooted again until the network has come back and gone down again.
- **Apps:** logs when njsPC (4200), REM (8090) or dashPanel (5150) stop answering. Restarting them is off (`APP_RESTART=0`).
- **njsPC to REM link:** when njsPC logs 10 or more "server is not connected" warnings in two minutes for 3 minutes running, it restarts njsPC, at most once every 15 minutes (`LINK_RESTART=1`). The relays are held by a short latch njsPC keeps refreshing, so a lost link means the pump is off.

Everything is logged with the tag `pool-watchdog`:

```bash
journalctl -t pool-watchdog --since today
```

### Install or update

From this folder on a PC with ssh access to the Pi (`eric@192.168.50.56`):

```bash
scp watchdog/pool-watchdog.sh watchdog/pool-watchdog.service watchdog/pool-watchdog.timer eric@192.168.50.56:/tmp/
ssh eric@192.168.50.56 'sudo cp /usr/local/bin/pool-watchdog.sh /usr/local/bin/pool-watchdog.sh.bak && sudo install -m 755 /tmp/pool-watchdog.sh /usr/local/bin/pool-watchdog.sh && sudo install -m 644 /tmp/pool-watchdog.service /tmp/pool-watchdog.timer /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now pool-watchdog.timer'
```

The timer picks up the new script at its next run; nothing needs restarting. Check it with:

```bash
ssh eric@192.168.50.56 'bash -n /usr/local/bin/pool-watchdog.sh && echo syntax ok; systemctl list-timers pool-watchdog.timer --no-pager; journalctl -t pool-watchdog -n 5 --no-pager'
```

### Roll back

```bash
ssh eric@192.168.50.56 'sudo cp /usr/local/bin/pool-watchdog.sh.bak /usr/local/bin/pool-watchdog.sh'
```

### History

- 2026-10-04: first version (network restart at 3 minutes, reboot at 10).
- 2026-10-05: network restart at 15 minutes then every 30, reboot at 180.
- 2026-12-05 (installed 16:21): at most one reboot per outage. From 11-26 to 12-05 the Wi-Fi network was gone and the Pi rebooted every ~3 hours (about 75 times). Each reboot dropped the relays (pump and SWG off for about a minute), primed the pump, and, with no NTP and no clock chip, let the clock fall behind (about 16 minutes by the end). Tested with a simulated outage across reboots: one reboot at minute 180, no more in the next 400 minutes (network restarts continued), count cleared when the gateway answered, and a new outage could reboot again.

## journald

`Storage=persistent` keeps the system journal in `/var/log/journal` across reboots. `SystemMaxUse` caps it; journald splits it into files of one eighth of the cap and deletes the oldest file when it is full.

The cap was 100 MB until 2026-12-05. During the Wi-Fi outage (11-26 to 12-05) the restarting Cloudflare tunnel wrote about 26,000 lines an hour, so the system journal held only about 7 hours, and the earlier days survived only in the much quieter user journal. That flood came to about 19 MB an hour. At 500 MB (the card had 45 GB free) the same flood would keep about a day, and with the cloudflared backoff below it is much smaller. A normal hour is about 600 lines, so 500 MB holds roughly six weeks.

### Install or update

```bash
scp journald/persistent.conf eric@192.168.50.56:/tmp/
ssh eric@192.168.50.56 'sudo cp /etc/systemd/journald.conf.d/persistent.conf /etc/systemd/journald.conf.d/persistent.conf.bak && sudo install -m 644 /tmp/persistent.conf /etc/systemd/journald.conf.d/persistent.conf && sudo systemctl restart systemd-journald && journalctl --disk-usage'
```

Restarting journald loses no logs and touches nothing else. Rollback: copy the `.bak` back and restart journald again.

## cloudflared

`cloudflared.service` is the unit `cloudflared service install` wrote, kept here as a record only; do not copy it over the Pi's. `restart-backoff.conf` is a drop-in next to it: the first restart after a failure still comes after 5 s, and each further one waits longer, up to 5 minutes (5, 10, 20, 39, 77, 152, 300, 300, ... s). Without it the tunnel came back every ~7 s with no internet (1,264 restarts in 2.5 hours on 2026-12-05), about 25 journal lines each. With it, a long outage costs about 12 starts an hour.

The restart counter the backoff counts from is cleared by an explicit start or restart of the unit or by `systemctl reset-failed cloudflared`. So after a long outage, a later failure may wait up to 5 minutes before the tunnel tries again.

### Install or update

```bash
scp cloudflared/restart-backoff.conf eric@192.168.50.56:/tmp/
ssh eric@192.168.50.56 'sudo install -d /etc/systemd/system/cloudflared.service.d && sudo install -m 644 /tmp/restart-backoff.conf /etc/systemd/system/cloudflared.service.d/restart-backoff.conf && sudo systemctl daemon-reload && systemctl show cloudflared -p RestartUSec -p RestartSteps -p RestartMaxDelayUSec'
```

`daemon-reload` does not restart the running tunnel; the drop-in applies from its next restart. Rollback: delete the drop-in and run `sudo systemctl daemon-reload`.

## History (journald and cloudflared)

- 2026-10-04: journald persistent, capped at 100 MB.
- 2026-12-05 (drafted): journal cap raised to 500 MB, and the cloudflared restart backoff added.
