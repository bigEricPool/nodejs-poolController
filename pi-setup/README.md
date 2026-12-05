# Pi setup

Files installed by hand on the pool Pi (outside njsPC, dashPanel and REM), kept here so they are versioned and can be restored. Nothing in this folder is built or deployed by the build check; copying a file onto the Pi is a manual step, done only on the owner's yes.

| Folder | Installed at | What it does |
|---|---|---|
| `watchdog/` | `/usr/local/bin/pool-watchdog.sh`, `/etc/systemd/system/pool-watchdog.service`, `/etc/systemd/system/pool-watchdog.timer` | Network and app watchdog, run every minute by the timer. |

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
- 2026-12-05: at most one reboot per outage. From 11-26 to 12-05 the Wi-Fi network was gone and the Pi rebooted every ~3 hours (about 75 times). Each reboot dropped the relays (pump and SWG off for about a minute), primed the pump, and, with no NTP and no clock chip, let the clock fall behind (about 16 minutes by the end). Tested with a simulated outage across reboots: one reboot at minute 180, no more in the next 400 minutes (network restarts continued), count cleared when the gateway answered, and a new outage could reboot again.
