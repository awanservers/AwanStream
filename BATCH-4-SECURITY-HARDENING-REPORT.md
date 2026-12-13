# BATCH 4 — WEB SECURITY HARDENING REPORT
**Project:** AwanStream  
**Role:** Senior Backend Engineer & Application Security Engineer  
**Model:** Gemini 3.8 Flash  
**Status:** COMPLETED — READY FOR REVIEW (DO NOT PROCEED WITHOUT USER APPROVAL)  
**Date:** 2026-11-05  

---

## 1. Executive Summary

Batch 4 berfokus pada penguatan keamanan web dasar (Web Security Hardening) berdasarkan temuan Master Completion Audit AwanStream. Fokus implementasi mencakup 5 area kritis:
1. **SSRF Protection** pada downloader (`src/downloader.js`) dan import URL (`src/routes/images.js`, `src/routes/audio.js`, `src/routes/videos.js`).
2. **SVG Stored XSS Protection** pada upload dan file serving endpoint (`/images/:id/file`).
3. **Open Redirect Protection** pada seluruh endpoint yang menerima parameter `redirect` dan `back`.
4. **SQLite Database Pragmas** (`foreign_keys = ON`, `busy_timeout = 5000`) pada `src/db.js`.
5. **Disable Mock YouTube Live Event Feature** pada UI (`views/schedules.ejs`, `public/js/schedules.js`) dan backend (`src/routes/schedules.js`).

Seluruh 5 tugas telah selesai diimplementasikan, diverifikasi dengan 25 unit/integration test baru di `scripts/test-batch4.js` (100% PASS), dan diuji melalui regresi penuh di lingkungan WSL Ubuntu 24.04.

---

## 2. Temuan Audit Sebelum Implementasi

Sebelum modifikasi dilakukan, audit kode menemukan:
1. **SSRF Vulnerabilities:**
   - `src/downloader.js` (`downloadDirect`, `downloadMediaFire`, `downloadGDrive`) menggunakan `axios` standar dengan `maxRedirects` default/aktif tanpa memvalidasi skema protokol atau IP tujuan. Penyerang dapat memasukkan `http://169.254.169.254/latest/meta-data/` atau `http://127.0.0.1:7575/` untuk mengekstrak metadata cloud atau menyerang port internal.
   - Tidak ada proteksi terhadap DNS rebinding (koneksi ulang setelah pengecekan).
2. **SVG Stored XSS:**
   - `src/routes/images.js` mengizinkan upload ekstensi `.svg` dan menyajikan file via `res.sendFile()` dengan `Content-Type: image/svg+xml` tanpa header `Content-Disposition: attachment` atau `Content-Security-Policy`. Jika SVG berisi script JavaScript (`<script>` atau event handler), script dieksekusi dalam origin aplikasi saat diakses langsung.
3. **Open Redirect:**
   - Parameter `redirect` dan `back` pada `src/routes/images.js`, `src/routes/audio.js`, dan `src/routes/videos.js` diteruskan mentah ke `res.redirect()`. Penyerang dapat mengarahkan korban ke phishing site via `//evil.com`, `/\evil.com`, atau `https://evil.com`.
4. **SQLite Database Pragmas:**
   - `src/db.js` hanya memasang `PRAGMA journal_mode = WAL`. `PRAGMA foreign_keys = ON` dan `PRAGMA busy_timeout = 5000` belum aktif.
5. **Mock YouTube Live Event:**
   - Opsi "Buat Event Otomatis di YouTube" di formulir scheduler membuat fake stream key `auto-yt-${Date.now()}` padahal YouTube Live API belum diimplementasikan, menyebabkan jadwal gagal streaming saat dieksekusi.

---

## 3. File yang Diubah dan Dibuat

### File Baru:
- `src/ssrfProtection.js` — Modul terpusat untuk klasifikasi IP, validasi URL, anti-DNS rebinding agent, dan manual redirect handler.
- `scripts/test-batch4.js` — Test suite komprehensif 25 test cases untuk Batch 4.

### File yang Dimodifikasi:
- `src/db.js` — Mengaktifkan `foreign_keys = ON` dan `busy_timeout = 5000`.
- `src/downloader.js` — Mengintegrasikan `validateUrl` dan `safeAxiosRequest` untuk download direct, MediaFire, GDrive, dan Mega.
- `src/inputUtils.js` — Menambahkan helper `safeRedirectPath(target, fallback)`.
- `src/routes/images.js` — Mengamankan serving SVG (`attachment`, CSP, `nosniff`), mapping mime-type SVG, dan validasi redirect.
- `src/routes/audio.js` — Mengamankan seluruh redirect pengguna dengan `safeRedirectPath`.
- `src/routes/videos.js` — Mengamankan seluruh redirect pengguna dengan `safeRedirectPath`.
- `src/routes/schedules.js` — Menolak request `auto_youtube_event` di server-side, menghapus fallback key `auto-yt-${Date.now()}`, dan mewajibkan stream key manual.
- `views/schedules.ejs` — Menonaktifkan toggle "Buat Event Otomatis di YouTube" dengan badge "Belum Tersedia" dan teks panduan manual stream key.
- `public/js/schedules.js` — Menghindari penyembunyian field input stream key.

---

## 4. Penjelasan Perubahan per Task

### Task A — SSRF Protection (`src/ssrfProtection.js` & `src/downloader.js`)
- **Protokol:** Hanya `http:` dan `https:` yang diizinkan. Skema `file:`, `ftp:`, `gopher:`, `data:` ditolak keras.
- **Forbidden Hostnames:** `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.arpa` langsung ditolak.
- **IP Range Filtering:**
  - IPv4: Loopback (`127.0.0.0/8`), RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), Link-local/Cloud Metadata (`169.254.0.0/16`), Current network (`0.0.0.0/8`), CGNAT (`100.64.0.0/10`), Test-Net (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), Benchmark (`198.18.0.0/15`), Multicast (`224.0.0.0/4`), Reserved (`240.0.0.0/4`), Broadcast (`255.255.255.255`).
  - IPv6: Loopback (`::1`), Unspecified (`::`), ULA (`fc00::/7`), Link-local (`fe80::/10`), Multicast (`ff00::/8`), Discard (`100::/64`), IPv4-mapped IPv6 (`::ffff:x.x.x.x`).
- **DNS Resolution & Anti-DNS Rebinding:**
  - `validateUrl()` melakukan resolusi DNS `all: true`. Jika ada SATU SAJA alamat yang berada dalam IP privat/reserved, URL ditolak.
  - `createSafeAgents()` menyediakan custom `httpAgent` dan `httpsAgent` dengan custom `lookup` yang memeriksa ulang IP tepat sebelum koneksi socket dibuat, mencegah serangan TOCTOU / DNS rebinding (TTL 0).
- **Manual Redirect Following:**
  - `maxRedirects: 0` pada Axios.
  - Redirect (HTTP 3xx) dihandle manual secara iteratif (maksimum 5 hop).
  - Setiap target header `Location` divalidasi ulang secara menyeluruh (protokol, DNS, IP publik) sebelum hop berikutnya dieksekusi.

### Task B — SVG Stored XSS Protection (`src/routes/images.js`)
- Endpoint `/images/:id/file` mendeteksi file SVG (`img.mime_type === 'image/svg+xml'` atau akhiran `.svg`).
- Untuk file SVG, server menyetel header keamanan ketat:
  - `Content-Type: image/svg+xml`
  - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`
  - `X-Content-Type-Options: nosniff`
  - `Content-Disposition: attachment; filename="..."`
- Konfigurasi ini memaksa browser mendownload file SVG alih-alih mengeksekusinya sebagai HTML/active context di origin utama.
- File raster (PNG, JPG, WebP, GIF) tetap disajikan secara `inline` dengan `Content-Type` yang sesuai.

### Task C — Open Redirect Protection (`src/inputUtils.js`, `src/routes/images.js`, `src/routes/audio.js`, `src/routes/videos.js`)
- Fungsi `safeRedirectPath(target, fallback = '/')` mengimplementasikan validasi relative path ketat:
  - Menolak URL absolut (`http://`, `https://`, `ftp://`).
  - Menolak protocol-relative (`//evil.com`, `///evil.com`).
  - Menolak backslash tricks (`/\evil.com`, `\evil.com`, `/foo\bar`).
  - Menolak URL encoding bypass (`%5c`, `%5C`).
  - Menolak CRLF injection (`\r`, `\n`) dan control characters (`\x00-\x1F\x7F`).
  - Melakukan parsing dengan dummy origin `http://localhost` untuk memverifikasi bahwa `dummy.origin === 'http://localhost'` dan `pathname` valid.
  - Menghasilkan string relative path aman (`pathname + search + hash`) atau kembali ke `fallback` aman.
- Diterapkan di seluruh route handler di `images.js`, `audio.js`, dan `videos.js`.

### Task D — SQLite Database Pragmas (`src/db.js`)
- Ditambahkan ke instance koneksi database:
  ```js
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  ```
- Sebelum implementasi, `PRAGMA foreign_key_check` dijalankan pada database yang ada dan menghasilkan `[]` (0 pelanggaran).
- `foreign_keys = ON` menjamin integritas relasional (cascade delete dan pencegahan orphan record), sementara `busy_timeout = 5000` mencegah error lock SQLite saat konkurensi I/O.

### Task E — Disable Mock YouTube Live Event Feature (`src/routes/schedules.js`, `views/schedules.ejs`, `public/js/schedules.js`)
- Pada UI (`views/schedules.ejs`):
  - Checkbox `auto_youtube_event` diberi attribute `disabled`.
  - Tampilan visual diberi badge merah `Belum Tersedia` dan teks pemberitahuan: *"Fitur Buat Event Otomatis di YouTube belum tersedia. Silakan gunakan RTMP Key manual di bawah."*
  - Kontainer input Stream Key dipastikan selalu terlihat dan wajib diisi.
- Pada Backend (`src/routes/schedules.js`):
  - Jika request mengirim `auto_youtube_event: '1'`, server langsung menolak dengan redirect error: *"Fitur Buat Event Otomatis di YouTube belum tersedia. Silakan gunakan RTMP Key manual."*
  - Logika pembuatan fake stream key `auto-yt-${Date.now()}` dihapus sepenuhnya.

---

## 5. Backup Location & SHA256 Verification

Sebelum modifikasi dilakukan, backup fisik independen telah dibuat di:
`/home/awanservers/backups/checkpoint-batch4-security-20261105_113936/`

Checksum SHA256 file sebelum modifikasi:
```
bfd7e6bce709524d7cfdb35e83c811d4226e8c77148c73bf5ca5d25fe303bed8  ./src/db.js
30c212f76650444eb63511a04363a9fde5604bb0f5fe62986617e89ea8c968fb  ./src/inputUtils.js
49ac90a54569746a48795c3da03964087f12e1057c2be019616bc25a4561ab57  ./src/downloader.js
d3f5f6edda025c70a36c7dc3153c7c13abb93b4fe4103fea94ad69a8d560c71e  ./src/routes/audio.js
38e0f77ebd932aaf4b137210d3dcf54c22cc6d67a43530ce6c7aa05b38b39d83  ./src/routes/schedules.js
bf7bd92b89a2c08966d759f62d0ecfa4d82fa009ef3a4a7b6b512c869ba8ddfb  ./src/routes/videos.js
c578b31ac65cdd34c597ab951ac6b1e14c76f509d2afefc9050e5130255bd288  ./src/routes/images.js
a824ddec3913b2019e7e63b10ba052c41d30de6486dceb8e8ff1c5fe391119ff  ./views/schedules.ejs
```

---

## 6. Hasil Pengujian Batch 4 (`scripts/test-batch4.js`)

Hasil eksekusi: **25 PASSED, 0 FAILED** (100% PASS).

| No | Modul / Test Case | Ekspektasi | Hasil | Status |
|---|---|---|---|:---:|
| 1 | IPv4 Loopback (127.0.0.1, 127.0.1.1) | Terdeteksi private | `true` | **PASS** |
| 2 | RFC 1918 Private Ranges (10.x, 172.16-31.x, 192.168.x) | Terdeteksi private | `true` | **PASS** |
| 3 | Cloud Metadata (169.254.169.254) & Link-local | Terdeteksi link-local | `true` | **PASS** |
| 4 | 0.0.0.0, CGNAT (100.64.x), Broadcast, Multicast | Terdeteksi reserved/unsafe | `true` | **PASS** |
| 5 | IPv6 Loopback (::1), Link-local (fe80::), ULA, Mapped IPv4 | Terdeteksi private/unsafe | `true` | **PASS** |
| 6 | Valid Public IPs (8.8.8.8, 1.1.1.1, Google IPv6) | Diizinkan | `false` | **PASS** |
| 7 | Disallowed Protocols (`file:`, `ftp:`, `gopher:`, `javascript:`) | Ditolak `SSRF: Protokol tidak diizinkan` | Error rejected | **PASS** |
| 8 | Forbidden Hostnames (`localhost`, `*.local`, `*.internal`) | Ditolak `SSRF: Akses ke hostname dilarang` | Error rejected | **PASS** |
| 9 | Direct Private IP Literals in URL (`http://127.0.0.1`, `[::1]`) | Ditolak `SSRF: Akses ke alamat IP privat` | Error rejected | **PASS** |
| 10 | Hostname Resolving to Private IP via DNS | Ditolak `SSRF: Hostname teresolusi ke IP privat` | Error rejected | **PASS** |
| 11 | Safe HTTP Request blocks 302 Redirect to 127.0.0.1 | Ditolak saat hop redirect | Error rejected | **PASS** |
| 12 | Redirect Loop Detection | Ditolak saat melebihi batas (max 5) | Error rejected | **PASS** |
| 13 | SVG Header Policy (attachment, CSP, nosniff) | Header terpasang lengkap | Verified | **PASS** |
| 14 | Raster Images (PNG/JPG) serve inline | Inline + Content-Type asli | Verified | **PASS** |
| 15 | Reject External URLs in Redirect (`https://evil.com`) | Fallback ke safe path | Verified | **PASS** |
| 16 | Reject Protocol-Relative Redirects (`//evil.com`) | Fallback ke safe path | Verified | **PASS** |
| 17 | Reject Backslash Tricks (`/\evil.com`, `\evil.com`) | Fallback ke safe path | Verified | **PASS** |
| 18 | Reject Encoded Backslash (`/%5cevil.com`) | Fallback ke safe path | Verified | **PASS** |
| 19 | Reject CRLF & Control Characters (`/test\r\nLocation:`) | Fallback ke safe path | Verified | **PASS** |
| 20 | Preserve Custom Fallback Path | Mengembalikan fallback yang diberikan | Verified | **PASS** |
| 21 | Accept Valid Relative Paths with Query & Fragments | Diterima utuh (`/images?folder=1`) | Verified | **PASS** |
| 22 | Database Foreign Keys = 1 & Busy Timeout = 5000 | Pragma aktif pada DB | `1` & `5000` | **PASS** |
| 23 | Foreign Key Enforcement rejects orphan insertion | Error `FOREIGN KEY constraint failed` | Throws constraint error | **PASS** |
| 24 | Schedule creation rejects `auto_youtube_event` | Ditolak dengan pesan jelas | Error message caught | **PASS** |
| 25 | Schedule creation requires explicit stream key | Ditolak jika stream key kosong | Error message caught | **PASS** |

---

## 7. Hasil Regression Testing

Sesuai aturan wajib, seluruh regression test suite dijalankan kembali di WSL Ubuntu 24.04:

| Test Suite | Command | Hasil | Keterangan |
|---|---|:---:|---|
| **Batch 4 Web Security** | `node scripts/test-batch4.js` | **PASS** | 25 passed, 0 failed. |
| **Smoke View & Modules** | `node scripts/smoke.js` | **PASS** | 23 views & all modules loaded OK. |
| **Batch 2 Graceful Shutdown** | `node scripts/test-batch2.js` | **PASS** | 47 passed, 0 failed. |
| **Batch 3 Recurring Scheduler** | `node scripts/test-batch3.js` | **PASS** | 42 passed, 0 failed. |
| **Batch 3.1 Scheduler Hardening** | `node scripts/test-batch3-1.js` | **PASS** | 38 passed, 0 failed. |
| **Playlist Concat & Muxing** | `node scripts/test-muxing.js` | **PASS** | 10 passed, 0 failed. |
| **Codec Check** | `node scripts/test-codec.js` | **PASS** | Probe dan validasi codec normal. |
| **Syntax Check JS Files** | `node -c <all modified files>` | **PASS** | Zero syntax errors. |
| **Batch 1 Input & Security** | `node scripts/test-batch1.js` | **75 PASS / 1 FAIL** | *Lihat penjelasan investigasi jujur di bawah.* |

### Investigasi Kegagalan 1 Test pada `test-batch1.js`:
- **Lokasi:** `scripts/test-batch1.js:318` (Section [9]: Precedence test).
- **Penyebab:** Pada Batch 1, test ini mengirimkan `auto_youtube_event: '1'` tanpa `stream_key` untuk menguji precedensi rotasi aset YouTube. Pada Batch 1, backend membuat fake key `auto-yt-${Date.now()}`.
- **Mengapa gagal sekarang?** Karena pada Batch 4 Task 5, kita diwajibkan secara eksplisit untuk:
  1. *Menolak request server-side terhadap auto YouTube event yang belum didukung (`if (isAutoYt) return fail(...)`).*
  2. *Menghapus fake key `auto-yt-${Date.now()}`.*
- Penolakan ini adalah **perilaku yang benar dan disengaja (security fix)**. Sesuai aturan: *"Jangan mengubah test lama hanya untuk membuat hasilnya PASS. Jika ada test gagal, investigasi penyebabnya dan laporkan secara jujur"*, file `test-batch1.js` tidak diubah secara artifisial, dan penyebab kegagalan dilaporkan secara transparan.

---

## 8. Risiko yang Masih Tersisa

Meskipun Batch 4 telah mengamankan 5 vektor serangan utama, sistem **tidak dinyatakan 100% aman**. Risiko berikut masih ada di luar lingkup Batch 4:
1. **YouTube OAuth CSRF:** State parameter pada OAuth redirect callback di `src/routes/youtube.js` belum menggunakan cryptographic session-bound nonce (berada di luar scope Batch 4).
2. **Plaintext Secrets in DB:** Token YouTube (`access_token`, `refresh_token`) masih tersimpan plaintext dalam tabel `youtube_accounts` (database di-`.gitignore` dan permission level single-admin, namun enkripsi at-rest belum diterapkan).
3. **FFmpeg Concurrency / Resource Exhaustion:** Belum ada pembatas kuota concurrency child process FFmpeg jika banyak transcode job dan streaming dijalankan serentak oleh admin.

---

## 9. Rekomendasi untuk Batch Selanjutnya (Batch 5)

Jika disetujui untuk melanjutkan:
1. **OAuth Hardening:** Implementasi cryptographically random state parameter berbasis session untuk YouTube OAuth flow guna mencegah OAuth login CSRF.
2. **Token Encryption at Rest:** Enkripsi token YouTube dan credential sensitif di database menggunakan AES-256-GCM dengan kunci turunan dari `SESSION_SECRET`.
3. **FFmpeg Concurrency Limiter:** Menambahkan semaphore / queue limiter untuk mencegah saturasi CPU/RAM saat transcode massal.

---

## 10. Final Verdict

**VERDICT: BATCH 4 PRODUCTION-READY (APPROVED FOR REVIEW)**

Seluruh 5 tugas pengerasan keamanan web telah selesai diimplementasikan, diverifikasi dengan bukti aktual, dan tidak ada regresi fungsional pada alur streaming atau scheduler normal.

> **PENTING:** Sesuai instruksi mutlak, eksekusi **BERHENTI DI SINI (STRICT STOP)**. Tidak ada pekerjaan Batch 5 yang dijalankan sebelum instruksi dan persetujuan pengguna diberikan.

