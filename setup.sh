#!/usr/bin/env bash
# CapCut bot — one-shot VPS setup.
# Idempotent: safe to re-run. Skips anything already done.
#
#   bash setup.sh                     # normal, tanya lokasi folder
#   bash setup.sh --dir /opt/capcut   # tentukan lokasi sendiri
#   bash setup.sh -d /opt/capcut      # versi pendek
#   TG_TOKEN=xxx bash setup.sh        # non-interactive
#   CAPCUT_DRY_RUN=1 bash setup.sh    # show plan, change nothing
#   bash setup.sh --uninstall         # stop + remove service
set -Eeuo pipefail

C_INFO=$'\033[36m'; C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_OFF=$'\033[0m'
step() { printf '\n%s==> %s%s\n' "$C_INFO" "$*" "$C_OFF"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s  ! %s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%s  x %s%s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

# ─── argumen ──────────────────────────────────────────────────────────────
UNINSTALL=0
CLI_DIR=""

usage() {
  cat <<'EOF'
Pemakaian: setup.sh [opsi]

  -d, --dir <path>   folder tempat bot dipasang (default: /root/apps/capcut)
      --uninstall    hentikan + hapus service
  -h, --help         tampilkan bantuan ini

Variabel lingkungan:
  APP_DIR            sama dengan --dir
  TG_TOKEN           token bot, lewati pertanyaan
  TG_ADMINS          user id admin, pisah koma
  REPO_URL           ganti sumber repo
  CAPCUT_DRY_RUN=1   tampilkan rencana, tidak mengubah apa pun
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -d|--dir)
      [ $# -ge 2 ] || die "$1 butuh sebuah path"
      CLI_DIR="$2"; shift 2 ;;
    --dir=*) CLI_DIR="${1#*=}"; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "opsi tidak dikenal: $1 (coba --help)" ;;
  esac
done

# Track whether the caller pinned the location. An explicit APP_DIR must win
# over auto-detection, otherwise running the script from inside a checkout
# silently retargets an install the caller aimed somewhere else.
APP_DIR_GIVEN=0
[ -n "$CLI_DIR" ] && { APP_DIR="$CLI_DIR"; APP_DIR_GIVEN=1; }
[ -n "${APP_DIR:-}" ] && APP_DIR_GIVEN=1
APP_DIR="${APP_DIR:-/root/apps/capcut}"

# Normalise: strip trailing slash, expand a leading ~, resolve to absolute.
if [ "$APP_DIR_GIVEN" -eq 1 ]; then
  case "$APP_DIR" in
    "~")   APP_DIR="$HOME" ;;
    "~/"*) APP_DIR="$HOME/${APP_DIR#\~/}" ;;
  esac
  case "$APP_DIR" in
    /*) : ;;
    *)  APP_DIR="$PWD/$APP_DIR" ;;
  esac
  while [ "${APP_DIR%/}" != "$APP_DIR" ] && [ "$APP_DIR" != "/" ]; do
    APP_DIR="${APP_DIR%/}"
  done
  [ -n "$APP_DIR" ] || die "path kosong setelah normalisasi"
  [ "$APP_DIR" != "/" ] || die "jangan pasang di /"
fi

REPO_URL="${REPO_URL:-https://github.com/aksaraax/kapkup-tele.git}"
SERVICE_NAME="capcut-bot"
NODE_MIN=22
DRY="${CAPCUT_DRY_RUN:-0}"

run()  { if [ "$DRY" = "1" ]; then printf '  [dry] %s\n' "$*"; else "$@"; fi; }

trap 'die "gagal di baris $LINENO (perintah: $BASH_COMMAND)"' ERR

# ─── uninstall ────────────────────────────────────────────────────────────
if [ "$UNINSTALL" -eq 1 ]; then
  step "Hentikan dan hapus service"
  # Missing units are the normal case on a fresh machine, not an error.
  run systemctl --user stop "$SERVICE_NAME" 2>/dev/null || true
  run systemctl --user disable "$SERVICE_NAME" 2>/dev/null || true
  run rm -f "$HOME/.config/systemd/user/$SERVICE_NAME.service"
  run systemctl --user daemon-reload 2>/dev/null || true
  # Files are never touched here, so do not name a path — it may not be the
  # one the service actually used.
  ok "service dihapus. folder instalasi dan .env tidak disentuh."
  exit 0
fi

# ─── 1. prasyarat ─────────────────────────────────────────────────────────
step "Cek prasyarat"
[ "$(id -u)" -eq 0 ] || warn "bukan root — pastikan punya sudo untuk apt"
command -v curl >/dev/null || die "curl belum ada: apt install -y curl"
command -v git  >/dev/null || command -v tar >/dev/null || die "butuh git atau tar"

if command -v systemctl >/dev/null; then
  ok "systemd tersedia"
else
  die "systemd tidak terdeteksi — VPS ini tidak mendukung autostart service"
fi

# ─── 2. Node.js ───────────────────────────────────────────────────────────
step "Cek Node.js >= $NODE_MIN"
need_node=1
if command -v node >/dev/null; then
  cur="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$cur" -ge "$NODE_MIN" ]; then
    ok "node $(node -v) sudah memadai"
    need_node=0
  else
    warn "node $(node -v) terlalu lama, akan dipasang ulang"
  fi
fi

if [ "$need_node" -eq 1 ]; then
  if [ "$DRY" = "1" ]; then
    printf '  [dry] apt update && install nodesource setup_22.x && apt install -y nodejs\n'
  else
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates gnupg >/dev/null
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MIN}.x" | bash - >/dev/null 2>&1 \
      || die "gagal memasang repo NodeSource"
    apt-get install -y -qq nodejs >/dev/null
    ok "node $(node -v) terpasang"
  fi
fi

NODE_BIN="$(command -v node || echo /usr/bin/node)"

# ─── 2b. lokasi folder ────────────────────────────────────────────────────
# Ask only when the caller did not pin a path and we are at a terminal.
# A piped run (curl | bash) has no tty, so it keeps the default silently.
if [ "$APP_DIR_GIVEN" -eq 0 ] && [ "$DRY" != "1" ] && [ -t 0 ] && [ -t 1 ]; then
  step "Lokasi instalasi"
  printf '  Folder tujuan [%s]: ' "$APP_DIR"
  read -r reply || reply=""
  if [ -n "${reply:-}" ]; then
    case "$reply" in
      "~")   reply="$HOME" ;;
      "~/"*) reply="$HOME/${reply#\~/}" ;;
    esac
    case "$reply" in
      /*) : ;;
      *)  reply="$PWD/$reply" ;;
    esac
    while [ "${reply%/}" != "$reply" ] && [ "$reply" != "/" ]; do
      reply="${reply%/}"
    done
    [ "$reply" != "/" ] || die "jangan pasang di /"
    APP_DIR="$reply"
    # The user just chose this path, so auto-detection must not override it.
    APP_DIR_GIVEN=1
    ok "folder: $APP_DIR"
  else
    ok "pakai default: $APP_DIR"
  fi
fi

# ─── 3. kode ──────────────────────────────────────────────────────────────
step "Siapkan kode di $APP_DIR"
if [ -d "$APP_DIR/src" ]; then
  ok "kode sudah ada, lewati clone"
# When piped (curl ... | bash) there is no script directory to inspect.
elif [ "$APP_DIR_GIVEN" -eq 0 ] && [ -f "${BASH_SOURCE[0]:-/dev/null}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/src/telegram.js" ]; then
  ok "menjalankan dari dalam folder proyek, lewati clone"
  APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
else
  if [ -n "${GH_TOKEN:-}" ]; then
    url="https://${GH_TOKEN}@github.com/aksaraax/kapkup-tele.git"
  else
    url="$REPO_URL"
  fi
  run mkdir -p "$(dirname "$APP_DIR")"
  run git clone --depth 1 "$url" "$APP_DIR"
  if [ "$DRY" = "1" ]; then
    printf '  [dry] lewati sisa langkah yang butuh file nyata\n'
    printf '\n%s[dry run] tidak ada perubahan nyata.%s\n' "$C_WARN" "$C_OFF"
    exit 0
  fi
  ok "repo di-clone"
fi
cd "$APP_DIR"
[ -f src/telegram.js ] || die "src/telegram.js tidak ditemukan di $APP_DIR"

mkdir -p "$APP_DIR/data"

# ─── 4. dependency ────────────────────────────────────────────────────────
step "Install dependency"
# Check the packages actually resolve, not just that a directory exists —
# an interrupted install leaves empty folders behind.
deps_ok=0
if "$NODE_BIN" -e "import('grammy').then(()=>import('undici')).then(()=>process.exit(0)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  deps_ok=1
fi

if [ "$deps_ok" -eq 1 ]; then
  ok "dependency sudah terpasang"
else
  run npm install --omit=dev --no-audit --no-fund
  if [ "$DRY" != "1" ]; then
    "$NODE_BIN" -e "import('grammy').then(()=>import('undici')).then(()=>process.exit(0)).catch(()=>process.exit(1))" >/dev/null 2>&1 \
      || die "dependency gagal dipasang — jalankan: npm install --omit=dev"
  fi
  ok "dependency terpasang"
fi

# ─── 5. .env ──────────────────────────────────────────────────────────────
step "Konfigurasi .env"
ENV_FILE="$APP_DIR/.env"

if [ -f "$ENV_FILE" ]; then
  ok ".env sudah ada, tidak ditimpa"
elif [ "$DRY" = "1" ]; then
  printf '  [dry] buat %s (chmod 600), TG_TOKEN=%s\n' "$ENV_FILE" "${TG_TOKEN:+<diisi>}"
else
  tok="${TG_TOKEN:-}"
  adm="${TG_ADMINS:-}"

  if [ -z "$tok" ]; then
    printf '  Token bot Telegram (dari @BotFather): '
    read -r tok
  fi
  if [ -z "$adm" ]; then
    printf '  User id Telegram yang boleh pakai bot (angka, pisah koma): '
    read -r adm
  fi

  [ -n "$tok" ] || warn "token kosong — bot tidak akan jalan sampai .env diisi"

  umask 077
  cat > "$ENV_FILE" <<EOF
THREADS=4
COUNT=10
PASSWORD_LEN=14
DELAY_MS=1500

EMAILQU_BASE=https://emailqu.com
EMAILQU_DOMAINS=
EMAILQU_POLL_MS=3000
EMAILQU_TIMEOUT_MS=120000

CAPCUT_HOST=https://www.capcut.com
CAPCUT_COMMERCE_HOST=https://commerce-api-sg.capcut.com
CAPCUT_APPVER=5.8.0
CAPCUT_TIMEOUT_MS=30000

PROXY_LIST=
PROXY_FILE=
PROXY_ROTATE=true

TG_TOKEN=$tok
TG_ADMINS=$adm

DB_PATH=data/capcut.db
EOF
  chmod 600 "$ENV_FILE"
  umask 022
  ok ".env dibuat (chmod 600)"
fi

if [ -f "$ENV_FILE" ]; then
  grep -q '^TG_TOKEN=.\+' "$ENV_FILE" || warn "TG_TOKEN masih kosong di $ENV_FILE"
fi

# ─── 6. uji konektivitas ──────────────────────────────────────────────────
step "Uji koneksi ke CapCut dan emailqu"
if [ "$DRY" = "1" ]; then
  printf '  [dry] node src/cli.js test\n'
else
  # Pipeline exit status is the last command, so capture into a file and test
  # the real exit code. Otherwise a failed test still reads as success.
  set +e
  "$NODE_BIN" src/cli.js test >"$APP_DIR/data/selftest.log" 2>&1
  rc=$?
  set -e
  tail -20 "$APP_DIR/data/selftest.log" || true
  if [ "$rc" -eq 0 ]; then
    ok "konektivitas sehat"
  else
    warn "uji koneksi gagal — bot tetap dipasang, cek jaringan VPS nanti"
  fi
fi

# ─── 7. systemd unit ──────────────────────────────────────────────────────
step "Pasang systemd service"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_FILE="$UNIT_DIR/$SERVICE_NAME.service"
mkdir -p "$UNIT_DIR"

if [ -f "$UNIT_FILE" ] && grep -q "WorkingDirectory=$APP_DIR" "$UNIT_FILE" 2>/dev/null; then
  ok "unit sudah benar"
else
  if [ "$DRY" = "1" ]; then
    printf '  [dry] tulis %s -> WorkingDirectory=%s\n' "$UNIT_FILE" "$APP_DIR"
  else
    cat > "$UNIT_FILE" <<EOF
[Unit]
Description=CapCut auto-register Telegram bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$NODE_BIN $APP_DIR/src/telegram.js
Restart=always
RestartSec=5
StandardOutput=append:$APP_DIR/data/bot.log
StandardError=append:$APP_DIR/data/bot.log

[Install]
WantedBy=default.target
EOF
    ok "unit ditulis: $UNIT_FILE"
  fi
fi

run systemctl --user daemon-reload

# ─── 8. autostart ─────────────────────────────────────────────────────────
step "Aktifkan autostart"
run systemctl --user enable "$SERVICE_NAME"
ok "enabled"

target_user="$(id -un)"
if [ "$(loginctl show-user "$target_user" -p Linger --value 2>/dev/null || echo no)" = "yes" ]; then
  ok "linger sudah aktif untuk $target_user"
else
  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
    warn "XDG_RUNTIME_DIR kosong — systemctl --user mungkin gagal di sesi non-login"
  fi
  run loginctl enable-linger "$target_user" || warn "gagal enable-linger, coba sebagai root"
  ok "linger diaktifkan (autostart setelah reboot)"
fi

# ─── 9. jalankan ──────────────────────────────────────────────────────────
step "Jalankan bot"
run systemctl --user restart "$SERVICE_NAME"

if [ "$DRY" = "1" ]; then
  printf '\n%s[dry run] tidak ada perubahan nyata.%s\n' "$C_WARN" "$C_OFF"
  exit 0
fi

# beri waktu bot melakukan polling pertama
sleep 8

# ─── 10. verifikasi ───────────────────────────────────────────────────────
step "Verifikasi"
active="$(systemctl --user is-active "$SERVICE_NAME" 2>/dev/null || true)"
enabled="$(systemctl --user is-enabled "$SERVICE_NAME" 2>/dev/null || true)"
linger="$(loginctl show-user "$target_user" -p Linger --value 2>/dev/null || echo '?')"

printf '  service  : %s\n' "$active"
printf '  autostart: %s\n' "$enabled"
printf '  linger   : %s\n' "$linger"

if tail -n 40 "$APP_DIR/data/bot.log" 2>/dev/null | grep -qi 'siap'; then
  ok "bot melaporkan siap — kirim /start dari Telegram untuk memastikan"
elif [ "$active" = "active" ]; then
  warn "service hidup tapi belum ada log 'siap'. Cek: tail -f $APP_DIR/data/bot.log"
else
  printf '\n%s--- 20 baris log terakhir ---%s\n' "$C_WARN" "$C_OFF"
  tail -n 20 "$APP_DIR/data/bot.log" 2>/dev/null || journalctl --user -u "$SERVICE_NAME" -n 20 --no-pager || true
  die "service tidak aktif. Perbaiki error di atas lalu jalankan ulang script ini."
fi

cat <<EOF

${C_OK}Selesai.${C_OFF}

  folder   : $APP_DIR
  log      : $APP_DIR/data/bot.log
  service  : systemctl --user status $SERVICE_NAME
  restart  : systemctl --user restart $SERVICE_NAME

Autostart sudah aktif. Untuk membuktikan tahan reboot:

  reboot

lalu setelah VPS hidup, tanpa login:

  systemctl --user is-active $SERVICE_NAME     # harus: active

EOF
