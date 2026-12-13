# CAPCUT BOT

Auto-register akun CapCut pakai email dari emailqu.com, plus login & plan checker.
Semua lewat HTTP request murni (tanpa browser), multi-thread, support proxy & Telegram.

## Status (terverifikasi live)

| Fitur | Hasil |
|---|---|
| Register single | ✅ OK |
| Register multi-thread 4×8 | ✅ 8/8 OK, 14.2 detik |
| Login + session check | ✅ 4/4 valid |
| Plan check | ✅ baca `subscribe_info.flag` dari `user_info` |
| Proxy | ✅ live-tested lewat HTTP proxy lokal (`CONNECT` terverifikasi, register tetap OK) |
| `.env` auto-load | ✅ via `process.loadEnvFile()` bawaan Node |
| Telegram bot | ✅ live `@qweqweqwecut_bot` (systemd `capcut-bot.service`, restart otomatis) |
| Settings dari bot | ✅ tersimpan di tabel `settings`, persist lintas restart |
| Password custom | ✅ 4 mode (random/fixed/list/template), terverifikasi live di register nyata |
| Hapus database | ✅ `/wipe` (konfirmasi 2 langkah) + `/purge` per status/plan |
| Checker output | ✅ hanya `pro` dan `free`, pro menampilkan sisa hari |
| File upload → check/save | ✅ auto-detect `.txt`/`.csv`, parser campuran format |
| Register interaktif | ✅ wizard pilih jumlah akun lalu thread |
| Proxy runtime | ✅ `/proxy <url>` dan `/proxy clear` tanpa restart |

## Install

```bash
npm install
cp .env.example .env   # lalu isi; otomatis dibaca, tanpa dotenv
```

Butuh Node.js >= 22 (pakai `node:sqlite` + `process.loadEnvFile`).

## Command

```bash
npm start                              # = telegram bot
npm run cli -- register --threads 4 --count 8

# register
node src/cli.js register --threads 4 --count 8

# cek login + plan akun tersimpan
node src/cli.js check --limit 10 --threads 4

# cek semua akun
node src/cli.js check --all

# cek akun dari file txt (tidak perlu masuk DB)
node src/cli.js check --file akun.txt --threads 3

# export akun ke txt
node src/cli.js export --out data/accounts.txt
node src/cli.js export --out pro.txt --plan pro --sep ':'

# import akun dari txt
node src/cli.js import --file akun.txt

# lihat & statistik
node src/cli.js list --limit 30
node src/cli.js stat

# proxy yang aktif
node src/cli.js proxy

# smoke test koneksi
node src/cli.js test

# telegram bot
node src/telegram.js
```

## Telegram bot

Set `TG_TOKEN` dari @BotFather, `TG_ADMINS` = user id kamu (pisah koma).

Command bot: `/start` `/help` `/register` `/check` `/status` `/cancel` `/list` `/stat`
`/export` `/import` `/settings` `/proxy` `/batal`

Semua tombol inline benar-benar menjalankan aksinya (bukan sekadar menyuruh
mengetik ulang command). Hanya `TG_ADMINS` yang bisa akses.

### Register interaktif

`/register` (atau tombol **Register**) menanyakan jumlah akun dulu, lalu jumlah
thread. Bisa diketik angkanya atau diklik. Progres dikirim per akun dan tidak
memblokir command lain — `/status` untuk progres, `/cancel` untuk stop.

### Kirim file akun

Kirim file `.txt` / `.csv` langsung ke bot. Bot mendeteksi sendiri isinya
(`|`, TAB, `:`, `,`, `;`, spasi), menampilkan jumlah terbaca + contoh, lalu
menawarkan tiga tombol:

- **Check N akun** — langsung cek plan semuanya
- **Simpan ke DB** — import saja
- **Check + simpan** — dua-duanya

Hasil check diringkas: total, jumlah sukses/gagal, breakdown plan, dan daftar
akun yang gagal beserta alasannya.

Kirim teks `email|password` (satu atau banyak baris) juga langsung tersimpan.

### Settings dari bot

`/settings` menampilkan semua nilai tersimpan dengan tombol per key. Klik satu,
kirim nilai barunya, langsung tersimpan ke SQLite dan dipakai worker tanpa
restart. Tombol **Reset ke default** mengembalikan semuanya.

Key yang bisa diubah: `threads`, `count`, `password_len`, `delay_ms`, `domains`,
`proxy_list`, `emailqu_timeout_ms`, `emailqu_poll_ms`.

### Password register (custom)

`/password` membuka menu password. Ada 4 mode:

| Mode | Perilaku |
|---|---|
| `random` | password acak sepanjang `password_len` (8–64) |
| `fixed` | semua akun pakai satu password yang sama |
| `list` | password diambil bergiliran dari daftar, siklus berulang |
| `template` | pola dengan `{rand}` (8 char) atau `{rand:N}` (N char) diisi acak |

Cara pakai:

```text
/password                  # buka menu, lihat mode aktif
/password Rahasia123!      # langsung set mode fixed dengan password ini
/password fixed            # ganti mode, lalu kirim nilainya
/password list             # kirim daftar, pisah koma atau baris baru
/password template         # kirim pola, mis. Cap{rand:6}!cut
/password random           # kembali ke acak
```

Lewat tombol: `/password` → klik mode → kirim nilainya. Tombol **test hasil**
menampilkan 3 contoh password berikutnya.

Nilai yang disimpan ada di tabel `settings`: `password_mode`, `password_fixed`,
`password_list`, `password_template`, `password_len`. Semuanya persist lintas
restart dan langsung dipakai `nextPassword()` di worker.

Catatan: berpindah mode mereset siklus `list` ke entri pertama. Tombol **test
hasil** ikut menggeser siklus karena memanggil generator sungguhan.

### Hapus database akun

Tombol **Hapus database** ada di menu utama `/start` (baris paling bawah).

`/wipe` juga bisa langsung diketik. Alurnya sengaja dua langkah:

1. Bot tampilkan jumlah akun per status + jumlah riwayat job
2. Tombol **Ya, hapus semua** / **Batal**

Hanya tombol konfirmasi yang benar-benar menghapus — mengirim `/wipe` saja tidak
menghapus apa pun. Kalau ada job register/check berjalan, penghapusan ditolak
sampai `/cancel`.

Yang dihapus: seluruh isi tabel `accounts` dan `runs`, sekaligus reset
`AUTOINCREMENT` supaya id mulai dari 1 lagi.

Yang **tidak** dihapus: tabel `settings` — threads, password, domain, dan proxy
tetap seperti sebelumnya.

Untuk hapus sebagian:

```text
/purge                      # menu: pilih status atau plan
/purge status failed        # hapus yang gagal saja
/purge plan free            # hapus semua akun plan free
```

Di CLI tetap bisa pakai filter langsung tanpa lewat bot.

### Format hasil checker

Hasil check membagi akun ke dua keranjang: **pro** dan **free**, plus baris
`gagal` yang tidak dihitung sebagai free.

Chat Telegram **tidak** menampilkan semua akun. Ringkasan di chat hanya memuat
hitungan dan daftar akun pro (karena itu yang punya durasi); seluruh detail
akun dikirim sebagai file `.txt`.

```text
hasil check — 1200 akun
sukses: 1150   gagal: 50

pro: 12
free: 1138

pro1@x.com — sisa 30 hari
pro2@x.com — sisa habis
pro3@x.com — sisa tidak diketahui
... 9 akun pro lagi di file

gagal: 50 (detail di file)

detail lengkap:
check-2026-12-130530.txt
```

Isi file, satu akun per baris:

```text
email|password|plan|durasi
```

Contoh:

```text
saraalpine869@fynxo.sbs|masuk123|pro|30 hari
free1@x.com|rahasia|free|-
bad@x.com|salah|gagal|Account doesn't exist
```

Aturan:

- kolom `plan` berisi `pro`, `free`, atau `gagal`
- kolom `durasi` berisi `30 hari`, `habis`, `tidak diketahui`, atau `-` untuk
  akun non-pro
- CLI menulis file yang sama: `node src/cli.js check ... --out hasil.txt`
  (default `data/check-<timestamp>.txt`)

### Live status di Telegram

Register dan check tidak lagi diam sampai selesai, dan tidak lagi mengirim satu
pesan per akun. Keduanya memakai **satu pesan yang diedit di tempat**
(`src/live.js`), diperbarui maksimal tiap 3 detik.

```text
register berjalan
██████░░░░░░  142/400 (35%)

ok: 138   gagal: 4
thread: 4   waktu: 2m 11s
eta: ~3m 58s

error terakhir:
  code 1204

/cancel untuk stop
```

Isi status: progress bar, `done/total` + persen, hitungan ok/gagal, jumlah pro
(khusus check), thread, waktu berjalan, ETA kasar, dan 3 error terakhir. Saat
job selesai pesan yang sama diedit menjadi ringkasan akhir — tidak ada pesan
duplikat, dan tidak ada pesan yang tertinggal dalam keadaan "berjalan" kalau
job error atau di-`/cancel`.

`/status` menampilkan counter yang sama tanpa menunggu job selesai.

Konstanta `LIVE_EDIT_MS = 3000` di `src/live.js` mengatur jeda edit.
- akun gagal login tidak dihitung sebagai free
- CLI menulis file yang sama: `node src/cli.js check ... --out hasil.txt`
  (default `data/check-<timestamp>.txt`)

### Sumber durasi

Durasi diambil dari commerce session, bukan `user_info`:

```text
POST https://commerce-api-sg.capcut.com/commerce/v1/subscription/user_info
body (JSON): {"aid":348188,"scene":"vip","from_db":true}
```

Field yang dipakai: `flag`, `start_time`, `end_time` (epoch detik),
`renewal_time`, `cur_vip_level`, `subscribe_type`, `product_id`,
`subscribe_cycle`, `cycle_unit`, `is_cancel_subscribe`,
`workspace_subscribe_info.vip_real_end`. Body harus JSON — bentuk form dibalas
`ret 34010105 login error`.

Sumber tanggal kedaluwarsa dibaca oleh `planExpiry()` di `src/worker.js`, yang
memindai payload `user_info` secara rekursif untuk field seperti `expire_time`,
`end_time`, `valid_time`, `expire_at`, dan varian lain. Nilai diterima dalam
bentuk detik, milidetik, string angka, atau ISO date. Kalau tidak ada satu pun
field tanggal, hasilnya `null` dan ditampilkan `tidak diketahui`.

Dua kolom baru menyimpan hasilnya: `plan_expire` (epoch detik) dan `plan_days`
(sisa hari bulat). Migrasi bersifat aditif, database lama tetap jalan.

### Proxy dari bot

```text
/proxy                                   # lihat daftar
/proxy http://host:8080
/proxy socks5://user:pass@host:1080
/proxy clear                             # kembali direct
```

Perubahan langsung dipakai (`ProxyPool.replace`) dan disimpan ke setting
`proxy_list`.

## Export / import akun (txt)

Export menulis `email<sep>password`, satu akun per baris.

```bash
node src/cli.js export --out data/accounts.txt          # default, pakai |
node src/cli.js export --out a.txt --sep ':'            # pakai :
node src/cli.js export --out a.txt --sep tab            # pakai TAB
node src/cli.js export --out a.txt --status logged_in   # filter status
node src/cli.js export --out a.txt --plan pro           # filter plan
node src/cli.js export --out a.txt --append             # tambah, jangan timpa
```

Import menerima campuran format dalam satu file. Pemisah dideteksi otomatis
dengan urutan `|`, TAB, `:`, `,`, `;`, lalu spasi. Password yang mengandung
pemisah tetap utuh (`pass|with|pipes` → `pass|with|pipes`). Baris kosong,
komentar `#` dan `//`, serta baris tanpa email valid akan dilewati dan dihitung.

```bash
node src/cli.js import --file akun.txt
# import 14 akun dari akun.txt — baru=14 update=0 (skip 0)
```

Import bersifat idempotent: akun yang sudah ada hanya di-update passwordnya,
status lama tidak direset.

Di Telegram:

- `/export` — bot kirim file txt (default `|`), `/export :` untuk titik dua
- `/export comma` — pakai koma
- `/import <path>` — import file yang ada di server
- **kirim file `.txt`/`.csv` langsung ke bot** — otomatis dibaca dan diimport

## Proxy

Dua cara:

```bash
# inline
PROXY_LIST=socks5://user:pass@1.2.3.4:1080,http://5.6.7.8:8080

# atau file, satu per baris
PROXY_FILE=/path/proxies.txt
```

Format didukung: `http://`, `https://`, `socks4://`, `socks5://`, dengan atau tanpa `user:pass@`.
`PROXY_ROTATE=1` (default) rotasi round-robin per request, `PROXY_ROTATE=0` pakai proxy pertama.

Tiap worker dapat proxy tetap lewat `byIndex(id)` supaya satu thread = satu exit IP
(session CapCut tidak loncat-loncat IP).

## Custom domain email

```bash
EMAILQU_DOMAINS=devkz.fun,meflo.site
```

Kosong = domain random dari `/api/domains/random`.

## Alur register (yang dipakai)

1. `bootstrap()` → ambil cookie `ttwid` dari union register + `passport_csrf_token`
2. `POST /passport/web/email/send_code` → `type=1` **wajib** kirim `password`, balasan berisi `email_ticket`
3. polling emailqu sampai email "Welcome to CapCut" masuk, ambil kode 6 digit
4. `POST /passport/web/email/register_verify_login` dengan body:
   `email, password, code, aid=348188, type=1, ticket=<email_ticket>`
   plus header `x-tt-passport-csrf-token` / `x-csrf-token`
5. sukses → simpan akun + cookie sesi ke SQLite

### Catatan penting

- Nama field tiket **harus** `ticket`, bukan `email_ticket` (yang terakhir balas error 10).
- Jangan tambah `birthday` / `region` — memicu risk block `1204`.
- Semua POST passport pakai `application/x-www-form-urlencoded`, JSON ditolak.
- Sign wajib: `md5("9e2c|" + path.slice(-7) + "|7|5.8.0|" + unixTime + "|0|11ac")` + header `device-time`.

## Plan check

Plan dibaca dari `POST /lv/v1/user/web/user_info` (`aid=348188`):
`data.subscribe_info.flag` → `true` = pro, `false` = free.

Endpoint commerce `batch_get` selalu balas `34010100 param error`, jadi tidak dipakai lagi.

## Struktur

```
src/config.js    env & konstanta
src/proxy.js     ProxyPool
src/http.js      CookieJar, sign, HttpClient (undici)
src/emailqu.js   client emailqu + extractCode
src/capcut.js    CapCutClient
src/db.js        SQLite (accounts, runs)
src/accountfile.js  parser + writer txt (email|password)
src/settings.js  setting persisten dari bot (tabel settings)
src/worker.js    Worker, runPool, checkPool, summarizePlan
src/cli.js       CLI
src/telegram.js  bot grammy
```

DB: `data/capcut.db` — tabel `accounts` (email, password, status, plan, plan_raw, cookies),
`runs` (riwayat job), dan `settings` (nilai dari bot).

## Service

```bash
systemctl --user status capcut-bot
systemctl --user restart capcut-bot
tail -f data/bot.log
```

Unit: `/root/.config/systemd/user/capcut-bot.service` (`Restart=always`, `Linger=yes`).

## Troubleshooting

| Error | Arti |
|---|---|
| `3` | parameter kurang (send_code tanpa password) |
| `7` | terlalu banyak percobaan, tunggu |
| `10` | tiket salah nama field / expired |
| `13` | sesi habis, login ulang |
| `1204` | risk control — payload ada field ekstra |
| `1703` | kode verifikasi salah/expired |
| `1205` | gagal kirim kode, coba lagi nanti |
