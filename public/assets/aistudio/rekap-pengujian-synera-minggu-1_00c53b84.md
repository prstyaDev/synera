# SYNERA v0.1.0-alpha — Rekap Pengujian Minggu 1

**Tanggal pengujian:** 16 Desember 2026  
**Lingkungan:** VPS Debian 13 (trixie), Node.js v22.23.3, npm 10.9.9  
**Lokasi repository:** `/data/home/synera/synera`  
**Workspace:** `/data/home/synera/workspaces`

## 1. Ringkasan

Pengujian fondasi Minggu 1 telah dilakukan pada VPS. Build, unit test, lint, bootstrap CLI, pemeriksaan keamanan workspace, Agent Runner dengan Node sebagai pengganti, simulator, prompt interaktif, pembatalan proses, serta pemeriksaan status akhir menunjukkan hasil yang sesuai pada sebagian besar checklist.

**Status keseluruhan: mayoritas checklist Minggu 1 lulus.**  
Ini bukan klaim bahwa seluruh fitur Minggu 1 sudah terbukti sempurna; keterbatasan dan pengujian lanjutan dicatat pada bagian 5.

## 2. Lingkungan dan instalasi

| Item | Hasil |
|---|---|
| OS | Debian GNU/Linux 13 (trixie) |
| Node.js | v22.23.3 |
| npm | 10.9.9 |
| Git | 2.47.3 |
| Repository | `/data/home/synera/synera` |
| Workspace root | `/data/home/synera/workspaces` |
| Database | `/data/home/synera/data/synera.db` |
| Temporary directory | `/tmp/synera` |

Catatan instalasi:
- `npm install` berhasil setelah metadata dependensi ESLint diselaraskan dengan ESLint 9.
- `npm run build` berhasil.
- `npm test` berhasil: **30/30 test lulus**, 0 gagal.
- `npm run lint` berhasil tanpa error.

## 3. Hasil pengujian

### 3.1 Build, test, dan bootstrap

| Pengujian | Hasil | Bukti / catatan |
|---|---|---|
| `npm install` | Lulus | Instalasi selesai; 0 vulnerability dilaporkan saat instalasi. |
| `npm run build` | Lulus | TypeScript build selesai tanpa error. |
| `npm test` | Lulus | 30 test lulus, 0 gagal. |
| `npm run lint` | Lulus | ESLint selesai tanpa error. |
| `synera init` | Lulus | Database, workspace default, dan admin berhasil dibuat. |
| `synera status` | Lulus | Status database, sesi, admin, dan dependensi terbaca. |

### 3.2 Allowlist dan validasi JID

| Pengujian | Hasil | Hasil aktual |
|---|---|---|
| Nomor tidak terdaftar (`/status`) | Lulus | `(tidak ada balasan — nomor belum terdaftar atau pesan dibatalkan)` |
| JID domain grup `@g.us` | Lulus | `Error: Domain JID tidak didukung; hanya @s.whatsapp.net yang diperbolehkan.` |

### 3.3 Isolasi workspace

| Pengujian | Hasil | Hasil aktual |
|---|---|---|
| Pindah ke `test-app` | Lulus setelah folder uji dibuat | `Siap, udah pindah ke *test-app*!` |
| Path traversal `/use ../../etc` | Lulus | `Folder harus tetap berada di dalam direktori workspaces.` |
| Symlink `jebakan` menuju `/etc` | Lulus | `Symlink keluar dari direktori workspaces ditolak.` |

Symlink uji telah dihapus setelah pengujian.

### 3.4 Izin file dan direktori

Perintah:
```bash
ls -ld data data/synera.db* /tmp/synera
```

| Path | Izin aktual | Target | Hasil |
|---|---:|---:|---|
| `data` | `drwx------` (700) | 700 | Lulus |
| `data/synera.db` | `-rw-------` (600) | 600 | Lulus |
| `/tmp/synera` | `drwx------` (700) | 700 | Lulus |

### 3.5 Agent Runner dan output

| Pengujian | Hasil | Hasil aktual |
|---|---|---|
| Runner dengan Node | Lulus | `HALO DARI SYNERA` berhasil ditangkap dan ditampilkan. |
| Output 20 baris | Lulus | Chat menampilkan ringkasan; lampiran dibuat di `/tmp/synera/`. |
| Verifikasi lampiran | Lulus | `wc -l` menunjukkan 20 baris; isi dimulai `baris 1` dan berakhir `baris 20`. |

Perintah runner yang diuji:
```bash
node --env-file=.env ./apps/cli/dist/index.js exec "console.log('HALO DARI SYNERA')" --agent node --agent-args="-e"

node --env-file=.env ./apps/cli/dist/index.js exec "for(let i=1;i<=20;i++) console.log('baris '+i)" --agent node --agent-args="-e"
```

### 3.6 Simulator dan perintah dasar

Simulator dijalankan dengan:
```bash
SYNERA_IDLE_PROMPT_MS=3000 node --env-file=.env ./apps/cli/dist/index.js sim --agent node --agent-args="-e"
```

| Pengujian | Hasil | Catatan |
|---|---|---|
| `/help` | Lulus | Daftar perintah tampil. |
| `/status` | Lulus | Proyek aktif `test-app`, status idle, antrean 0, pending 0. |
| `/tasks` | Lulus | Menampilkan tidak ada tugas berjalan/antre. |

### 3.7 Prompt interaktif 1/2/3

Prompt uji:
```javascript
process.stdout.write('Lanjut? [y/N] '); process.stdin.on('data',d=>{console.log('JAWAB:',d.toString().trim());process.exit(0)})
```

| Pilihan | Hasil | Bukti |
|---|---|---|
| Deteksi prompt | Lulus | Prompt `[y/N]` dikenali setelah idle 3 detik. |
| `2` — lihat konteks | Lulus | Konteks output terakhir ditampilkan dan tetap menunggu. |
| `1` — lanjut | Lulus | PTY menerima `y`; output menunjukkan `JAWAB: y`. |
| `3` — batal | Lulus | SYNERA menyatakan proses dibatalkan. |

### 3.8 `/cancel` dan pemeriksaan proses

Perintah uji:
```javascript
setInterval(()=>{},1000)
```

Setelah `/cancel`, simulator merespons:
```text
Sip, proses yang lagi jalan udah aku stop.
```

Pemeriksaan setelah keluar dari simulator:
```bash
ps -eo pid,ppid,pgid,args | grep '[s]etInterval'
```

Hasil: tidak ada output, sehingga tidak ditemukan proses dengan argumen `setInterval` yang masih berjalan.

## 4. Status akhir CLI

Perintah:
```bash
node --env-file=.env ./apps/cli/dist/index.js status
```

Ringkasan hasil yang terlihat:
- Database ada: `/data/home/synera/data/synera.db`
- Workspace: `/data/home/synera/workspaces`
- Mode SQLite: `WAL · FK ON`
- Admin: 1 terdaftar
- Sesi aktif: 1
- Pending: 0 aksi menunggu konfirmasi
- WA Auth: 0 key tersimpan
- Audit log: 10 total eksekusi
- Eksekusi terakhir mencatat `setInterval(...)` sebagai `cancelled`.
- Dependensi: Node.js dan Git `[OK]`; Agent CLI dan cloudflared `[OPSIONAL]`; pnpm `[OK]`.

## 5. Batasan dan hal yang belum diverifikasi

1. **Antigravity CLI asli belum diuji.** Binary `antigravity` belum terpasang. Pengujian Agent Runner menggunakan Node (`--agent node --agent-args="-e"`) sebagai pengganti. Karena itu, format argumen dan perilaku CLI Antigravity asli masih perlu diuji setelah tersedia.
2. **Penghentian seluruh process group belum terbukti tuntas.** Tidak ditemukan proses `setInterval` setelah `/cancel`, tetapi pemeriksaan ini saja belum membuktikan bahwa seluruh kemungkinan proses anak/subproses ikut dihentikan.
3. **cloudflared belum terpasang.** Sesuai roadmap, ini dibutuhkan untuk skill `live-preview` pada Minggu 3, bukan penghalang pengujian fondasi Minggu 1.
4. **Tes yang dilakukan adalah pengujian CLI lokal/simulator.** Gateway WhatsApp Baileys, pairing QR, normalisasi JID/LID end-to-end, anti-loop pesan, dan pengiriman media merupakan cakupan Minggu 2 dan belum diuji.
5. Pemeriksaan izin yang tercatat mencakup direktori `data`, file database utama, dan `/tmp/synera`; izin file WAL/SHM tidak tercantum pada output pemeriksaan tersebut.

## 6. Kesimpulan

Fondasi Minggu 1 menunjukkan hasil baik pada build, test, lint, bootstrap, SQLite, allowlist/JID, isolasi workspace, izin direktori/database, runner dasar, output panjang, simulator, prompt 1/2/3, dan pembatalan proses.

**Rekomendasi status:** tandai fondasi Minggu 1 sebagai *mayoritas checklist lulus*, dengan Antigravity CLI asli dan verifikasi process-group/subprocess sebagai catatan terbuka. Jangan menganggap integrasi WhatsApp atau Skill Engine sudah selesai; keduanya berada pada tahapan roadmap berikutnya.

## 7. Konteks untuk agent coding

Dokumen ini adalah **laporan hasil pengujian**, bukan permintaan untuk mengubah kode.

Saat menindaklanjuti:
- Jangan mengubah kode atau konfigurasi hanya berdasarkan laporan ini.
- Pertahankan hasil pengujian dan catatan keterbatasan sebagai baseline.
- Jika melanjutkan roadmap, fokus berikutnya adalah Minggu 2: WhatsApp Gateway & UX layar HP, sesuai Technical Specification v0.1 (Revised).
- Minta persetujuan sebelum melakukan perubahan file, instalasi paket, atau tindakan pada VPS.
