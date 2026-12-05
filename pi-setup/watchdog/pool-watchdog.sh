#!/bin/bash
# Pings the default gateway; restarts networking after 3 failed minutes and reboots after 10.
# Logs (and optionally restarts) njsPC / REM / dashPanel when their web ports stop answering.
APP_RESTART=0
D=/run/pool-watchdog; mkdir -p $D
ip=127.0.0.1
PM2DIR=$(for d in $(ls -d /home/eric/.nvm/versions/node/*/bin 2>/dev/null | sort -rV); do [ -x "$d/pm2" ] && echo "$d" && break; done)
bump() { n=$(( $(cat $D/$1 2>/dev/null || echo 0) + 1 )); echo $n > $D/$1; echo $n; }
gw=$(ip route | awk '/^default/ {print $3; exit}')
if [ -n "$gw" ] && ping -c 3 -W 2 "$gw" >/dev/null 2>&1; then rm -f $D/net
else
  n=$(bump net); logger -t pool-watchdog "no reply from gateway '$gw' ($n minutes)"
  if [ $n -ge 15 ] && [ $(( (n - 15) % 30 )) -eq 0 ]; then
    if systemctl is-active --quiet NetworkManager; then systemctl restart NetworkManager; else systemctl restart dhcpcd; ip link set wlan0 down; ip link set wlan0 up; fi
  fi
  [ $n -ge 180 ] && { logger -t pool-watchdog "rebooting"; systemctl reboot; }
fi
for a in njsPC:4200 REM:8090 dashPanel:5150; do
  name=${a%%:*}; port=${a##*:}
  if curl -s -o /dev/null -m 5 http://$ip:$port/; then rm -f $D/$name
  else
    n=$(bump $name); logger -t pool-watchdog "$name not answering on port $port ($n minutes)"
    [ "$APP_RESTART" = 1 ] && [ $n -eq 5 ] && su - eric -c "PATH=$PM2DIR:\$PATH pm2 restart $name"
  fi
done
# njsPC's link to REM: relays are held on by a short latch that njsPC keeps refreshing, so a link that is down for minutes means the pump is off.
LINK_RESTART=1
L=/home/eric/.pm2/logs/njsPC-out.log
if [ -r "$L" ]; then
  now=$(date '+%d/%m/%Y, %H:%M'); prev=$(date -d '1 minute ago' '+%d/%m/%Y, %H:%M')
  c=$(tail -n 600 "$L" | grep -F -e "[$now" -e "[$prev" | grep -c "server is not connected")
  if [ "$c" -ge 10 ]; then
    n=$(bump njsPClink); logger -t pool-watchdog "njsPC cannot reach REM: $c warnings in the last two minutes ($n minutes in a row)"
    if [ "$LINK_RESTART" = 1 ] && [ $n -ge 3 ] && [ $(( $(date +%s) - $(cat $D/lastrestart 2>/dev/null || echo 0) )) -gt 900 ]; then
      logger -t pool-watchdog "restarting njsPC"; date +%s > $D/lastrestart; rm -f $D/njsPClink; su - eric -c "PATH=$PM2DIR:\$PATH pm2 restart njsPC"
    fi
  else rm -f $D/njsPClink; fi
fi
