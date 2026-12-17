# SYNERA

> **Mobile-to-VPS coding assistant lewat WhatsApp** — ringan, self-hosted, dan ramah di layar HP.  
> Status saat ini: **`v0.1.0-alpha`** *(Minggu 1 & Minggu 2 selesai · mode admin-only)*

Pernah kepikiran ingin cek proyek, minta perubahan kecil, atau lanjut *ngoprek* repo di VPS saat lagi di jalan—tapi malas buka laptop atau mengetik perintah panjang di terminal SSH HP?

**SYNERA** adalah jembatan ringan (modular monolith Node.js + TypeScript) yang berjalan di VPS Debian/Linux milikmu sendiri. Kamu cukup chat santai dari WhatsApp pribadi ke nomor bot WhatsApp-mu, dan SYNERA meneruskannya ke coding agent CLI di dalam folder `workspaces/` yang terisolasi.

---

## Cara Kerjanya

Setup yang paling disarankan adalah memakai **2 nomor WhatsApp** (misalnya nomor pribadi di WhatsApp biasa, dan nomor kedua di **WhatsApp Business** khusus untuk bot):

```text
  [WA Pribadi Kamu]
   (admin allowlist)
          │
          │ chat santai / `/use` / `/status` / `1-2-3`
          ▼
  [WA Business Bot]  ◄── tertaut ke SYNERA (QR atau kode 8 karakter di 1 HP)
          │
          ▼
  [SYNERA di VPS]    ──► Core Engine + Antrean FIFO + SQLite (sesi & audit)
          │
          ▼
  [Agent CLI / PTY]  ──► berjalan aman di dalam folder `workspaces/<proyek>`
```

*(Kalau baru punya 1 nomor, SYNERA juga menyediakan mode opsional `--allow-self-chat` untuk chat ke nomor sendiri.)*

---

## Fitur yang Sudah Tersedia

- **Chat ringkas khusus layar HP:** Output `< 15` baris dikirim langsung di chat. Jika `>= 15` baris, SYNERA merangkumnya singkat (maks. 3 baris) dan melampirkan file `.txt` lengkapnya.
- **Pairing fleksibel (termasuk 1 HP):** Bisa menautkan WhatsApp lewat **QR code di terminal** atau **kode pairing 8 karakter** (`--pair-phone`) supaya bisa dipairing dari 1 HP saja tanpa kamera kedua.
- **Sesi WhatsApp tersimpan di SQLite:** Menggunakan satu file database (`WAL` mode) tanpa ratusan file kecil—lebih hemat inode dan aman di VPS kecil (misalnya 20 GB disk).
- **Auto-reconnect & anti-loop:** Otomatis menyambung ulang saat koneksi putus, mengabaikan riwayat chat lama saat baru menyala, dan tidak akan membalas pesannya sendiri.
- **Konfirmasi interaktif `1 / 2 / 3`:** Saat CLI berhenti dan menunggu jawaban (misalnya `[y/N]`), SYNERA otomatis meneruskannya ke WhatsApp—balas **1** (lanjut), **2** (lihat konteks lengkap), atau **3** (batal).
- **Antrean aman & `/cancel` instan:** Tugas dari admin yang sama dijalankan satu per satu (FIFO) agar file proyek tidak bentrok, sementara `/cancel` langsung menghentikan proses beserta seluruh turunannya (*process group*).
- **Isolasi workspace:** Pindah proyek lewat `/use <folder>`—SYNERA menolak path traversal (`../`) dan symlink yang keluar dari `workspaces/`.
- **Maintenance otomatis:** Rutin membersihkan file lampiran sementara yang sudah lama, konfirmasi kedaluwarsa, dan audit log lama.
- **Simulator lokal:** Bisa diuji langsung di terminal (`synera sim` / `synera exec`) tanpa perlu menghubungkan WhatsApp terlebih dahulu.

---

## Roadmap Pengembangan

| Tahap | Fokus | Status |
|---|---|---|
| **Minggu 1** | Struktur monorepo, SQLite (`WAL`), `CoreEngine`, antrean FIFO, PTY runner (`1/2/3`, `/cancel`), CLI lokal (`init`, `status`, `sim`, `exec`) | Selesai |
| **Minggu 2** | Gateway WhatsApp (QR & pairing code 1 HP), `wa_auth_state` di SQLite, auto-reconnect, auto-link JID/LID, lampiran + cleanup berkala, `synera start` | Selesai |
| **Minggu 3** | Skill Engine (`skills/*/SKILL.md` + validasi + hot-reload) & 3 skill bawaan (`repo-ops`, `runtime-runner`, `live-preview` via `cloudflared`) | Berikutnya |
| **Minggu 4** | Hardening lanjutan, template `systemd`, skrip installer Debian, uji stabilitas reconnect 48 jam | Rencana |

> **Catatan versi:** Pada `v0.1`, SYNERA sengaja dibatasi hanya untuk **pemilik/admin (`role = 'admin'`)**. Dukungan role tamu (`friend`) dijadwalkan untuk `v0.2`.

---

## Prasyarat

- **Node.js** 20+ atau 22+ LTS (teruji di Node 22 pada Debian 13)
- **npm** (atau `pnpm`) dan **Git**
- **Build tools Linux** (dibutuhkan bila `better-sqlite3` atau `node-pty` perlu build native saat instalasi):
  ```bash
  sudo apt update && sudo apt install -y git build-essential python3
  ```
- **2 nomor WhatsApp** (disarankan: WhatsApp pribadi untuk admin + WhatsApp Business untuk bot)
- **Opsional:**
  - `antigravity` CLI (coding agent default; untuk uji coba awal kamu bisa pakai `node`)
  - `cloudflared` (baru diperlukan di Minggu 3 untuk skill `live-preview`)

---

## Mulai Cepat

### 1. Install dependensi & build

```bash
npm install
npm run build
```

*(Opsional)* Pastikan semua unit test lolos di mesinmu:

```bash
npm test
```

### 2. Siapkan konfigurasi (`.env`)

Salin file contoh lalu sesuaikan seperlunya:

```bash
cp .env.example .env
```

Minimal periksa 3 baris ini di `.env`:

```env
SYNERA_ADMIN_PHONE="081234567890"          # Nomor WA pribadi kamu (yang boleh memberi perintah)
SYNERA_ADMIN_NAME="NamaKamu"               # Nama panggilan di balasan SYNERA
SYNERA_WORKSPACES_DIR="/home/synera/workspaces"
```

> **Penting:** CLI SYNERA membaca environment variable dari shell dan **tidak** memuat file `.env` secara otomatis. Sebelum menjalankan perintah `synera`, muat dulu variabelnya dengan:
> ```bash
> set -a && source .env && set +a
> ```
> atau jalankan langsung dengan flag bawaan Node 22:
> ```bash
> node --env-file=.env ./apps/cli/dist/index.js <perintah>
> ```

### 3. Inisialisasi admin & database

```bash
npm run synera -- init --phone 081234567890 --name NamaKamu
```

*(Atau cukup `npm run synera -- init` untuk mode interaktif di terminal.)*  
Perintah ini akan membuat folder database (`./data/synera.db`), folder workspace default, dan memeriksa dependensi yang tersedia.

Cek hasilnya kapan saja:

```bash
npm run synera -- status
```

### 4. Uji coba lokal tanpa WhatsApp (opsional)

Jika `antigravity` CLI belum terpasang, kamu bisa mengetes alur penuh SYNERA memakai `node`:

```bash
# Satu perintah langsung
node ./apps/cli/dist/index.js exec "/status"

# Simulasi chat interaktif (pakai `=` untuk argumen yang diawali tanda `-`)
node ./apps/cli/dist/index.js sim --agent node --agent-args="-e"
```

Di dalam `sim`, coba ketik `/help`, `/use`, atau `console.log("Halo dari VPS!")`. Ketik `exit` atau `Ctrl+C` untuk keluar.

### 5. Hubungkan ke WhatsApp

#### Opsi A — Pairing dari 1 HP (Kode 8 Karakter, Disarankan)

Jalankan perintah ini dengan **nomor WhatsApp Business bot** (bukan nomor pribadimu):

```bash
node ./apps/cli/dist/index.js start --pair-phone 62822xxxx
```

1. Terminal akan menampilkan kode 8 karakter, misalnya `AB12-CD34`.
2. Buka **WhatsApp Business** (nomor bot) di HP-mu.
3. Masuk ke menu **Perangkat Tertaut → Tautkan perangkat**.
4. Pilih **"Tautkan dengan nomor telepon saja"**, lalu masukkan kode tersebut.
5. Setelah terhubung, kirim `/help` dari **WhatsApp pribadi kamu** ke nomor bot!

#### Opsi B — Pairing dari 2 Perangkat (QR Code)

```bash
node ./apps/cli/dist/index.js start
```

Scan QR code yang muncul di terminal lewat menu **Perangkat Tertaut → Tautkan perangkat** di WhatsApp Business nomor bot.

#### Opsi tambahan saat `start`

- `--reset-auth` — menghapus sesi WhatsApp lama di SQLite jika ingin menautkan ulang nomor/perangkat.
- `--allow-self-chat` — hanya jika kamu memakai **1 nomor saja** dan ingin mengirim perintah lewat chat ke dirimu sendiri.

---

## Perintah di Chat (WhatsApp & Simulator)

| Perintah | Fungsi |
|---|---|
| `/help` | Menampilkan daftar perintah singkat |
| `/status` | Cek kondisi SYNERA, proyek aktif, antrean, dan jumlah riwayat |
| `/use` | Melihat daftar folder proyek di dalam `workspaces/` |
| `/use <folder>` | Berpindah ke folder proyek tertentu |
| `/tasks` | Melihat tugas yang sedang berjalan atau mengantre |
| `/cancel` | Menghentikan proses yang sedang berjalan (beserta subprosesnya) |
| `1` / `2` / `3` | Menjawab konfirmasi CLI (**1** lanjut, **2** lihat detail, **3** batal) |
| *Teks bebas* | Diteruskan sebagai instruksi ke agent CLI di folder proyek aktif |

---

## Perintah CLI

Kamu bisa menjalankan CLI lewat `npm run synera -- <perintah>` atau `node ./apps/cli/dist/index.js <perintah>`:

| Perintah | Keterangan |
|---|---|
| `init [--phone] [--name] [--lid] [--db] [--workspaces]` | Setup awal database SQLite, admin, dan folder workspace default |
| `status [--db] [--workspaces]` | Menampilkan ringkasan database, admin, status sesi WA, dan dependensi |
| `sim [--from] [--agent] [--agent-args="..."]` | Simulator chat interaktif lokal di terminal |
| `exec "<pesan>" [--from] [--agent] [--agent-args="..."]` | Menjalankan satu pesan lalu keluar |
| `start [--pair-phone] [--allow-self-chat] [--reset-auth]` | Menyalakan gateway WhatsApp + core engine + maintenance dalam satu proses |
| `help` | Menampilkan bantuan singkat CLI |

---

## Daftar Variabel Lingkungan (`.env`)

| Variabel | Default | Keterangan |
|---|---|---|
| `SYNERA_DB_PATH` | `./data/synera.db` | Lokasi file SQLite (tidak boleh langsung di root `/tmp`) |
| `SYNERA_WORKSPACES_DIR` | `/home/synera/workspaces` | Folder induk semua proyek yang boleh diakses |
| `SYNERA_DEFAULT_WORKSPACE` | `default` | Nama subfolder proyek bawaan |
| `SYNERA_TMP_DIR` | `/tmp/synera` | Folder privat (`0700`) untuk lampiran sementara |
| `SYNERA_AGENT_BIN` | `antigravity` | Nama atau path binary coding agent CLI |
| `SYNERA_AGENT_ARGS` | `""` | Argumen tambahan sebelum prompt (dipisah tanpa shell) |
| `SYNERA_IDLE_PROMPT_MS` | `20000` | Waktu diam (ms) sebelum output terminal dicek sebagai prompt `1/2/3` |
| `SYNERA_DEFAULT_TIMEOUT_MS` | `300000` | Batas waktu eksekusi per tugas (ms) |
| `SYNERA_PENDING_TTL_MS` | `600000` | Batas waktu tunggu jawaban konfirmasi `1/2/3` (ms) |
| `SYNERA_COUNTRY_CODE` | `62` | Kode negara bawaan untuk normalisasi nomor `08...` |
| `SYNERA_ADMIN_PHONE` | `""` | Nomor WhatsApp pribadi admin (dipakai saat `init`) |
| `SYNERA_ADMIN_NAME` | `Owner` | Nama panggilan admin |
| `SYNERA_WA_PAIR_PHONE` | `""` | Nomor WA bot (digit + kode negara, tanpa `+`) untuk pairing code 1 HP |
| `SYNERA_ALLOW_SELF_CHAT` | `false` | Set `true` hanya jika memakai 1 nomor untuk chat ke diri sendiri |
| `SYNERA_WA_LOG_LEVEL` | `silent` | Level log internal gateway (`silent`, `error`, `warn`, `info`, `debug`, `trace`) |
| `SYNERA_CLEANUP_INTERVAL_MS` | `900000` | Interval pembersihan berkala (ms, default 15 menit) |
| `SYNERA_TMP_MAX_AGE_MS` | `900000` | Umur maksimum file lampiran sementara sebelum dihapus (ms) |
| `SYNERA_AUDIT_RETENTION_DAYS` | `30` | Lama penyimpanan riwayat audit log (hari) |

*(Kredensial atau API key untuk agent CLI yang kamu pakai mengikuti aturan masing-masing CLI dan tidak perlu ditaruh dengan prefix `SYNERA_`.)*

---

## Struktur Proyek

```text
synera/
├── apps/
│   ├── cli/                # Entry point CLI (`init`, `status`, `sim`, `exec`, `start`)
│   └── gateway-whatsapp/   # Integrasi WhatsApp (Baileys), sesi SQLite, pairing QR/kode
├── packages/
│   └── core/               # CoreEngine, AgentRunner (node-pty), SQLite, antrean, utilitas aman
├── skills/                 # Folder skill modular (hadir di Minggu 3)
├── scripts/                # Skrip utilitas & installer (hadir di Minggu 4)
├── .env.example            # Contoh konfigurasi environment
└── package.json            # Script workspace monorepo
```

---

## Keamanan & Privasi

- **Allowlist ketat:** Chat dari nomor asing, grup, broadcast, dan channel diabaikan total tanpa balasan.
- **Isolasi 2 nomor:** Pesan keluar (`fromMe`) diabaikan secara default agar aktivitas chat biasa di WhatsApp Business tidak pernah memicu perintah.
- **Kredensial privat:** Folder database dan file `.db` dikunci khusus pemilik (`0700` / `0600`) dengan `secure_delete` aktif agar sesi lama bersih saat dihapus atau logout.
- **Workspace & lampiran terjaga:** Path proyek diverifikasi ulang tepat sebelum proses dijalankan (menolak `../` dan symlink keluar). Lampiran hanya dibaca dari `SYNERA_TMP_DIR` dan langsung dihapus setelah terkirim.
- **Isolasi environment:** Seluruh variabel `SYNERA_*` dan rahasia internal umum tidak ikut diteruskan ke proses agent CLI.
- **Jangan commit file sensitif:** `.env*` (selain `.env.example`) dan `data/*.db*` sudah otomatis diabaikan di `.gitignore`.

---

## Script NPM

| Script | Fungsi |
|---|---|
| `npm run build` | Kompilasi TypeScript seluruh workspace |
| `npm test` | Menjalankan seluruh unit & integration test |
| `npm run lint` | Pemeriksaan kode dengan ESLint 9 |
| `npm run synera -- <arg>` | Menjalankan SYNERA CLI |
| `npm run clean` | Menghapus hasil build (`dist/` dan `*.tsbuildinfo`) |

---

## Kendala Umum (FAQ)

- **Kenapa pengaturan di `.env` tidak ikut terbaca?**  
  CLI SYNERA tidak memuat `.env` secara otomatis. Jalankan `set -a && source .env && set +a` dulu, atau pakai `node --env-file=.env ./apps/cli/dist/index.js ...`.
- **Nomor mana yang dimasukkan ke `--pair-phone`?**  
  Masukkan **nomor bot** (WhatsApp Business) yang ingin ditautkan ke server, **bukan** nomor pribadi kamu. Nomor pribadi didaftarkan saat `synera init` (`SYNERA_ADMIN_PHONE`).
- **Muncul error saat memakai `--agent-args -e`?**  
  Gunakan tanda `=` agar flag tidak dianggap milik CLI SYNERA: `--agent-args="-e"`.
- **Muncul peringatan `Agent CLI (antigravity)` belum terpasang?**  
  Normal jika kamu memang belum memasangnya. Kamu tetap bisa menjalankan `status`, `sim`, `exec`, dan `start`—atau sementara arahkan `--agent node --agent-args="-e"` untuk pengujian.
- **Sesi WhatsApp terputus karena `logged out` atau `connection replaced`?**  
  - Jika `logged out`, SYNERA otomatis menghapus sesi lama; cukup jalankan ulang `synera start` untuk pairing lagi.
  - Jika `connection replaced`, artinya ada proses/perangkat lain yang membuka sesi yang sama. SYNERA berhenti dengan aman agar tidak saling menendang—pastikan hanya 1 instance SYNERA yang aktif.
