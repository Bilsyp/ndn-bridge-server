#!/usr/bin/env bash
# reset-bridge.sh — bikin ndn-bridge fresh sebelum tiap run (state memo kosong)
#
# Pakai (di VM bridge):
#   ./reset-bridge.sh            stop -> hapus repo memo -> start -> tunggu siap   (default)
#   ./reset-bridge.sh stop       stop saja
#   ./reset-bridge.sh start      start saja (repo tidak dihapus)
#   ./reset-bridge.sh status     cek jalan / tidak
#
# Dari mesin Mahimahi lewat hook mm-run-one.sh:
#   PRE_RUN="ssh user@bridge-vm /path/ndn-bridge/reset-bridge.sh" ./mm-run-one.sh TRACE V42_D
#   (NFD CS di-erase oleh script nfdc lo sendiri; script ini tidak menyentuh NFD)
#
# Env opsional:
#   BRIDGE_DIR=<folder script ini>   root ndn-bridge (tempat package.json & ./data/ndn-repo)
#   START_CMD="npm run start"       (= node server.js, lihat package.json)
#   REPO_DIR=data/ndn-repo           relatif ke BRIDGE_DIR (= REPO_PATH di ndn-repo-manager.js)
#   WS_PORT=<port>                   port WebSocket bridge. Default sama dengan yang dipakai
#                                    server.js: env PORT, lalu PORT di .env, lalu 5152
#   READY_PATTERN="Prefix registered"   baris log yang menandai repo /ndn/memo siap
#   START_TIMEOUT=60                 detik maksimum menunggu siap
#   STOP_TIMEOUT=10                  detik menunggu stop halus sebelum SIGKILL
#
# Bridge dijalankan di background (session sendiri), PID disimpan di .bridge.pid,
# output console ke logs/console/bridge_<waktu>.log (+ symlink latest.log).
# Bridge yang dulu di-start manual (npm run start di terminal) tetap ditemukan lewat port.

set -euo pipefail

BRIDGE_DIR=${BRIDGE_DIR:-$(cd "$(dirname "$(readlink -f "$0")")" && pwd)}
START_CMD=${START_CMD:-npm run start}
REPO_DIR=${REPO_DIR:-data/ndn-repo}
# PORT dari .env bridge (baris PORT=... terakhir), tanpa tanda kutip / spasi / CR
env_file_port() {
  local f=$BRIDGE_DIR/.env
  [[ -f $f ]] || return 0
  sed -n 's/^[[:space:]]*\(export[[:space:]]\+\)\{0,1\}PORT[[:space:]]*=[[:space:]]*//p' "$f" |
    tail -n 1 | tr -d "\"' \r"
}
# Urutan sama dengan dotenv di server.js: env PORT menang atas .env
WS_PORT=${WS_PORT:-${PORT:-$(env_file_port)}}
WS_PORT=${WS_PORT:-5152}
READY_PATTERN=${READY_PATTERN:-Prefix registered}
START_TIMEOUT=${START_TIMEOUT:-60}
STOP_TIMEOUT=${STOP_TIMEOUT:-10}

PIDFILE=$BRIDGE_DIR/.bridge.pid
CONSOLE_DIR=$BRIDGE_DIR/logs/console

log() { echo "[reset-bridge $(date +%H:%M:%S)] $*"; }
die() { echo "[reset-bridge] ERROR: $*" >&2; exit 1; }

[[ $WS_PORT =~ ^[0-9]+$ ]] || die "WS_PORT/PORT bukan angka: '$WS_PORT'"

[[ -f $BRIDGE_DIR/package.json ]] || die "package.json tidak ada di $BRIDGE_DIR (set BRIDGE_DIR)"

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$WS_PORT") 2>/dev/null; }

# PID yang listen di WS_PORT (untuk bridge yang di-start manual)
port_pids() {
  if command -v ss >/dev/null; then
    ss -ltnpH "sport = :$WS_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u
  elif command -v fuser >/dev/null; then
    fuser -n tcp "$WS_PORT" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  fi
}

alive() { [[ -n ${1:-} ]] && kill -0 "$1" 2>/dev/null; }

do_status() {
  local pid=""
  [[ -f $PIDFILE ]] && pid=$(<"$PIDFILE")
  if alive "$pid"; then
    log "jalan (pgid $pid), port $WS_PORT $(port_open && echo terbuka || echo BELUM terbuka)"
  elif port_open; then
    log "port $WS_PORT terbuka tapi bukan dari script ini (pid: $(port_pids | tr '\n' ' '))"
  else
    log "tidak jalan"; return 1
  fi
}

do_stop() {
  local pid="" waited=0 targets=()
  [[ -f $PIDFILE ]] && pid=$(<"$PIDFILE")

  if alive "$pid"; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true   # satu grup: npm + node
    targets=("$pid")
  fi
  # bridge manual / sisa proses yang masih pegang port
  local p
  for p in $(port_pids); do
    [[ $p == "${pid:-x}" ]] && continue
    log "stop proses manual di port $WS_PORT (pid $p)"
    kill -TERM "$p" 2>/dev/null || true
    targets+=("$p")
  done
  if ((${#targets[@]} == 0)) && ! port_open; then
    rm -f "$PIDFILE"; log "bridge memang tidak jalan"; return 0
  fi

  while port_open || { alive "$pid" && ((waited < STOP_TIMEOUT * 2)); }; do
    ((waited >= STOP_TIMEOUT * 2)) && break
    sleep 0.5; waited=$((waited + 1))
  done
  if port_open || alive "$pid"; then
    log "belum mati setelah ${STOP_TIMEOUT}s, SIGKILL"
    alive "$pid" && { kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true; }
    for p in $(port_pids); do kill -KILL "$p" 2>/dev/null || true; done
    sleep 1
    port_open && die "port $WS_PORT masih dipakai setelah SIGKILL"
  fi
  rm -f "$PIDFILE"
  log "bridge stop"
}

do_wipe() {
  local repo
  repo=$(readlink -m "$BRIDGE_DIR/$REPO_DIR")
  # pengaman: hanya hapus folder di dalam BRIDGE_DIR yang namanya sesuai
  [[ $repo == "$BRIDGE_DIR"/* && $repo == */ndn-repo ]] || die "REPO_DIR mencurigakan: $repo"
  if [[ -e $repo ]]; then
    rm -rf -- "$repo"
    log "repo memo dihapus: $repo"
  else
    log "repo memo sudah kosong"
  fi
}

do_start() {
  port_open && die "port $WS_PORT sudah dipakai; jalankan '$0 stop' dulu"
  mkdir -p "$CONSOLE_DIR"
  local out="$CONSOLE_DIR/bridge_$(date +%Y%m%d-%H%M%S).log"
  ln -sfn "$(basename "$out")" "$CONSOLE_DIR/latest.log"

  # session baru -> PID = PGID, jadi stop bisa mematikan npm + node sekaligus
  (cd "$BRIDGE_DIR" && exec setsid bash -c "exec $START_CMD" </dev/null >"$out" 2>&1) &
  local pid=$!
  echo "$pid" >"$PIDFILE"
  log "start '$START_CMD' (pgid $pid) → $out"

  local t=0
  while ((t < START_TIMEOUT * 2)); do
    alive "$pid" || { tail -n 20 "$out" >&2; rm -f "$PIDFILE"; die "bridge mati saat start (log di atas)"; }
    if grep -q -- "$READY_PATTERN" "$out" && port_open; then
      log "siap: repo /ndn/memo terdaftar & port $WS_PORT terbuka ($((t / 2))s)"
      return 0
    fi
    sleep 0.5; t=$((t + 1))
  done
  tail -n 20 "$out" >&2
  die "belum siap setelah ${START_TIMEOUT}s (pattern '$READY_PATTERN' / port $WS_PORT)"
}

case ${1:-reset} in
  reset)  do_stop; do_wipe; do_start ;;
  stop)   do_stop ;;
  start)  do_start ;;
  wipe)   do_stop; do_wipe ;;
  status) do_status ;;
  -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "perintah tidak dikenal: $1 (reset|stop|start|wipe|status)" ;;
esac
