#!/bin/bash
# lanpulse: check for or install operating-system updates, from the admin view's "Operating system
# updates" card. netswitch.py starts it as the transient systemd unit lanpulse-os-update, so it carries
# on when an update restarts Docker (and with it the dashboard's collector) halfway through.
#   os-update.sh check      refresh the package lists and count the updates waiting
#   os-update.sh install    install every update waiting
# Linux Mint uses its own mintupdate-cli (the same updates and policy as the Update Manager); other
# distros use their package manager. Local changes to configuration files are always kept.
# Progress goes to config/os-update.log, the outcome to config/os-update.json (read by the admin view).
set -u
APP=${APP:-/opt/monitor}
. "$APP/scripts/pkg.sh"
ST=$APP/config/os-update.json
LOG=$APP/config/os-update.log
MODE=${1:-check}
case "$MODE" in check|install) ;; *) echo "usage: $0 check|install"; exit 2 ;; esac
export DEBIAN_FRONTEND=noninteractive
STARTED=$(date +%s)
OS=$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-Linux}" | tr -d '"\\')
MINT=""; command -v mintupdate-cli >/dev/null 2>&1 && MINT=1
TOOL=${MINT:+mintupdate-cli}; TOOL=${TOOL:-$PKG_MGR}
PREV_PENDING=$(sed -n 's/.*"pending": *\([0-9]*\).*/\1/p' "$ST" 2>/dev/null)

# state STATE PENDING REBOOT [FINISHED]  (only fixed words and numbers go in, so printf is safe)
state() {
  printf '{"state": "%s", "action": "%s", "os": "%s", "tool": "%s", "started": %s, "finished": %s, "pending": %s, "reboot_required": %s}\n' \
    "$1" "$MODE" "$OS" "$TOOL" "$STARTED" "${4:-null}" "${2:-null}" "${3:-false}" > "$ST.tmp" && mv "$ST.tmp" "$ST"
}

count_pending() {
  if [ -n "$MINT" ]; then mintupdate-cli list 2>/dev/null | grep -c .
  else case "$PKG_MGR" in
    apt-get) apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>/dev/null | grep -c '^Inst ' ;;
    dnf)     dnf -q check-update 2>/dev/null | grep -c '^[[:alnum:]]' ;;
    zypper)  zypper -n -q list-updates 2>/dev/null | grep -c '^v ' ;;
    pacman)  command -v checkupdates >/dev/null && checkupdates 2>/dev/null | grep -c . ;;
  esac; fi
}

reboot_required() {    # same tests as lanpulse-reboot-if-needed (setup.sh)
  [ -f /run/reboot-required ] && { echo true; return; }
  if command -v needs-restarting >/dev/null; then needs-restarting -r >/dev/null 2>&1 || { echo true; return; }; fi
  if command -v zypper >/dev/null; then zypper -q needs-rebooting >/dev/null 2>&1; [ $? -eq 102 ] && { echo true; return; }; fi
  echo false
}

refresh() {
  if [ -n "$MINT" ]; then apt-get update -o DPkg::Lock::Timeout=300
  else case "$PKG_MGR" in
    apt-get) apt-get update -o DPkg::Lock::Timeout=300 ;;
    dnf)     dnf makecache ;;
    zypper)  zypper -n refresh ;;
    pacman)  pacman -Sy ;;
  esac; fi
}

install_all() {
  if [ -n "$MINT" ]; then mintupdate-cli -r -y --keep-configuration upgrade
  else case "$PKG_MGR" in
    apt-get) apt-get -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold dist-upgrade \
               && apt-get -y -o DPkg::Lock::Timeout=300 autoremove ;;
    dnf)     dnf -y upgrade --refresh ;;
    zypper)  zypper -n update ;;
    pacman)  pacman -Syu --noconfirm ;;
    *)       echo "No supported package manager found"; return 1 ;;
  esac; fi
}

: > "$LOG"
exec >>"$LOG" 2>&1
echo "== $(date '+%Y-%m-%d %H:%M:%S') $MODE on $OS using $TOOL"
if [ "$MODE" = check ]; then
  state checking "${PREV_PENDING:-}" "$(reboot_required)"
  refresh
  rc=$?
else
  state installing "${PREV_PENDING:-}" "$(reboot_required)"
  install_all
  rc=$?
fi
n=$(count_pending); n=${n:-null}
if [ "$MODE" = check ] && [ "$n" != null ] && [ "$n" -gt 0 ] && [ -n "$MINT" ]; then
  echo "== updates waiting:"; mintupdate-cli list 2>/dev/null
fi
rb=$(reboot_required)
if [ $rc -eq 0 ]; then
  echo "== finished: ${n} update(s) waiting$([ "$rb" = true ] && echo ', restart needed to finish')"
  state done "$n" "$rb" "$(date +%s)"
else
  echo "== failed (exit code $rc)"
  state failed "$n" "$rb" "$(date +%s)"
fi
exit $rc
