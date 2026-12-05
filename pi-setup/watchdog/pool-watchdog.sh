#!/bin/bash
# Pings the default gateway; restarts networking after 15 failed minutes and every 30 minutes after that, and reboots after 180.
# At most REBOOT_MAX reboots per outage: the count is kept in /var/lib (it survives the reboot, unlike /run) and cleared once the
# gateway answers again. A network that is simply gone (router off, Wi-Fi network missing) is not fixed by rebooting, and every
# reboot drops the relays (pump and SWG off), primes the pump and, with no NTP, lets the clock fall behind.
# Logs (and optionally restarts) njsPC / REM / dashPanel when their web ports stop answering.
APP_RESTART=0
D=/run/pool-watchdog; mkdir -p $D
P=/var/lib/pool-watchdog; mkdir -p $P
REBOOT_MAX=1
ip=127.0.0.1
PM2DIR=$(for d in $(ls -d /home/eric/.nvm/versions/node/*/bin 2>/dev/null | sort -rV); do [ -x "$d/pm2" ] && echo "$d" && break; done)
bump() { n=$(( $(cat $D/$1 2>/dev/null || echo 0) + 1 )); echo $n > $D/$1; echo $n; }
gw=$(ip route | awk '/^default/ {print $3; exit}')
if [ -n "$gw" ] && ping -c 3 -W 2 "$gw" >/dev/null 2>&1; then
  rm -f $D/net
  if [ -f $P/reboots ]; then logger -t pool-watchdog "gateway '$gw' answers again; reboot count cleared (was $(cat $P/reboots))"; rm -f $P/reboots; fi
else
  n=$(bump net); logger -t pool-watchdog "no reply from gateway '$gw' ($n minutes)"
  if [ $n -ge 15 ] && [ $(( (n - 15) % 30 )) -eq 0 ]; then
    if systemctl is-active --quiet NetworkManager; then systemctl restart NetworkManager; else systemctl restart dhcpcd; ip link set wlan0 down; ip link set wlan0 up; fi
  fi
  if [ $n -ge 180 ]; then
    r=$(cat $P/reboots 2>/dev/null || echo 0)
    if [ "$r" -lt "$REBOOT_MAX" ]; then
      echo $(( r + 1 )) > $P/reboots; sync
      logger -t pool-watchdog "rebooting (reboot $(( r + 1 )) of $REBOOT_MAX for this outage)"; systemctl reboot
    elif [ $n -eq 180 ]; then
      logger -t pool-watchdog "not rebooting: $r reboot(s) already this outage did not bring the network back; network restarts continue every 30 minutes"
    fi
  fi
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
