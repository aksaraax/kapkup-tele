# Deploy di VPS baru

## Cara cepat (satu perintah)

Di VPS baru, sebagai root:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh)
```

Script menanyakan folder tujuan, token bot, dan user id admin, lalu
mengerjakan semuanya: Node 22+, clone repo, `npm install`, buat `.env`,
uji koneksi, pasang systemd unit, `enable-linger`, jalankan, dan verifikasi.

Folder tujuan bisa langsung ditentukan, jadi tidak perlu menunggu prompt:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh) -d /opt/capcut
```

Path menerima bentuk absolut, relatif, dan `~`. Garis miring di akhir
dibuang otomatis. `/` ditolak karena unit file akan menunjuk akar filesystem.

Non-interaktif (tanpa pertanyaan sama sekali):

```bash
APP_DIR=/opt/capcut TG_TOKEN=xxx TG_ADMINS=1348811171 \
  bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh)
```

Bantuan:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh) --help
```

Lihat rencana tanpa mengubah apa pun:

```bash
CAPCUT_DRY_RUN=1 TG_TOKEN=x bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh)
```

Hapus service (data dan `.env` tetap):

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/aksaraax/kapkup-tele/main/setup.sh) --uninstall -d /opt/capcut
```

Tanpa `-d`, uninstall tetap berjalan karena service-nya dipanggil lewat nama,
bukan lewat path.

Script aman dijalankan berkali-kali: bagian yang sudah beres dilewati.
Kalau ada langkah gagal, script berhenti dan menyebut baris penyebabnya.

Setelah selesai, buktikan autostart tahan reboot:

```bash
reboot
```

Lalu tanpa login sama sekali:

```bash
systemctl --user is-active capcut-bot     # harus: active
```

---

## Cara manual

Di bawah ini langkah yang sama, kalau ingin dikerjakan tangan.

Panduan ini ditulis untuk Ubuntu/Debian dengan akses `root`. Semua perintah
dijalankan di VPS baru, bukan di mesin lama.

Hasil akhir: bot jalan sebagai systemd user service, autostart menyala, dan
tetap hidup setelah reboot.

---

## 1. Node.js >= 22

```bash
apt update && apt install -y curl git ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs
node -v    # harus v22 atau lebih baru
```

`node:sqlite` dipakai proyek ini dan baru tersedia di Node 22+.

---

## 2. Ambil kode

```bash
mkdir -p /root/apps
cd /root/apps
git clone https://github.com/aksaraax/kapkup-tele.git capcut
cd capcut
```

Kalau repo privat, pakai token:

```bash
git clone https://<user>:<token>@github.com/aksaraax/kapkup-tele.git capcut
```

Alternatif tanpa Git: copy `capcut-deploy.tar.gz` ke VPS, lalu

```bash
mkdir -p /root/apps/capcut && tar xzf capcut-deploy.tar.gz -C /root/apps/capcut
cd /root/apps/capcut
```

---

## 3. Install dependency

```bash
cd /root/apps/capcut
npm install --omit=dev
```

Hanya dua dependency produksi: `grammy` dan `undici`.

---

## 4. Buat `.env`

`.env` tidak ada di repo (memang di-`.gitignore`). Buat manual:

```bash
cd /root/apps/capcut
umask 077
cat > .env <<'EOF'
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

TG_TOKEN=ISI_TOKEN_DARI_BOTFATHER
TG_ADMINS=1348811171

DB_PATH=data/capcut.db
EOF
chmod 600 .env
```

Ganti `TG_TOKEN` dengan token asli.

Catatan penting soal `.env`:

- **Tanpa tanda kutip.** Nilai berkomentar di baris yang sama
  (`THREADS=4  # jumlah`) tetap terbaca `4`, tapi jangan mengutip nilai:
  `X="5  # teks"` menghasilkan string apa adanya dan `Number()` jadi `NaN`.
- **`PROXY_ROTATE`** menerima `true/1/yes` (rotasi) dan `false/0/no/off`
  (pakai proxy pertama saja). Kosong = rotasi aktif.
- Token tidak boleh ada spasi atau newline tambahan.

---

## 5. Uji sebelum dijadikan service

```bash
cd /root/apps/capcut
node src/cli.js test
```

Yang harus muncul: alamat emailqu, jumlah pesan inbox, dan respons region
CapCut. Kalau sudah muncul, jalur jaringan + API sehat.

Uji register satu akun:

```bash
node src/cli.js register --threads 1 --count 1
```

Sukses ditandai `ok=1 gagal=0`. Akun tersimpan di `data/capcut.db`.

---

## 6. Jalankan bot sekali di depan

```bash
cd /root/apps/capcut
node src/telegram.js
```

Tunggu `telegram bot @<nama> siap`, lalu kirim `/start` dari Telegram.
Kalau sudah balas, `Ctrl+C` dan lanjut ke service.

Kalau muncul `akses ditolak`, `TG_ADMINS` belum berisi user id kamu.

---

## 7. Systemd service + autostart

```bash
mkdir -p /root/.config/systemd/user
cat > /root/.config/systemd/user/capcut-bot.service <<'EOF'
[Unit]
Description=CapCut auto-register Telegram bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/root/apps/capcut
ExecStart=/usr/bin/node /root/apps/capcut/src/telegram.js
Restart=always
RestartSec=5
StandardOutput=append:/root/apps/capcut/data/bot.log
StandardError=append:/root/apps/capcut/data/bot.log

[Install]
WantedBy=default.target
EOF
```

`WorkingDirectory` dan `ExecStart` harus menunjuk lokasi sebenarnya. Cek
`which node` — kalau bukan `/usr/bin/node`, sesuaikan `ExecStart`.

Aktifkan:

```bash
mkdir -p /root/apps/capcut/data
systemctl --user daemon-reload
systemctl --user enable --now capcut-bot
```

**Autostart setelah reboot** butuh lingering. Tanpa ini, service user hanya
hidup selama sesi login ada dan mati saat VPS reboot:

```bash
loginctl enable-linger root
loginctl show-user root -p Linger    # harus Linger=yes
```

---

## 8. Verifikasi

```bash
systemctl --user is-active capcut-bot     # active
systemctl --user is-enabled capcut-bot    # enabled
loginctl show-user root -p Linger         # Linger=yes
tail -f /root/apps/capcut/data/bot.log
```

Uji reboot betulan:

```bash
reboot
```

Setelah VPS hidup lagi, tanpa login sama sekali:

```bash
systemctl --user is-active capcut-bot
```

Kalau `active` dan bot membalas `/start`, autostart berhasil.

---

## Perintah harian

```bash
systemctl --user status capcut-bot
systemctl --user restart capcut-bot
systemctl --user stop capcut-bot
journalctl --user -u capcut-bot -n 50 --no-pager
tail -f /root/apps/capcut/data/bot.log
```

---

## Update kode

```bash
cd /root/apps/capcut
git pull
npm install --omit=dev
systemctl --user restart capcut-bot
```

---

## Troubleshooting

**`TG_TOKEN ditolak Telegram`** — token salah atau sudah di-revoke. Ambil baru
dari @BotFather, update `.env`, restart.

**Bot diam saja** — cek `tail data/bot.log`. Kalau ada `denied: <id>`,
`TG_ADMINS` belum memuat id itu.

**`Cannot find module 'node:sqlite'`** — Node terlalu lama. Pasang ulang
dengan Node 22+.

**Service mati setelah reboot** — `loginctl enable-linger root` belum
dijalankan.

**`EADDRINUSE` / bot tidak merespons karena instance lain** — token yang sama
hanya boleh dipakai satu proses polling. Matikan instance lain dulu.

**Register gagal semua dengan `verification email timeout`** — emailqu sedang
lambat atau domain diblokir. Naikkan `EMAILQU_TIMEOUT_MS`.

**Semua akun gagal `1204`/`1703`** — risk control CapCut. Kurangi `THREADS`,
naikkan `DELAY_MS`, atau pakai proxy residensial.

---

## Pindah database dari mesin lama (opsional)

Kalau akun hasil register lama mau dibawa:

```bash
# di mesin lama
scp /root/apps/capcut/data/capcut.db root@<ip-baru>:/root/apps/capcut/data/

# di VPS baru
chmod 600 /root/apps/capcut/data/capcut.db
systemctl --user restart capcut-bot
```

Tanpa file ini, VPS baru mulai dengan database kosong. Itu normal dan aman.
