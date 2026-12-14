# Audit Keamanan OWASP Top 10 2021 — AwanStream

Tanggal: 2026-12-14. Basis: v0.2.13 (commit bb2dfc9) + perbaikan audit ini.
Metode: review kode per kategori (3 kelompok), uji runtime HTTP lokal,
tes regresi `scripts/test-security.js` (13 tes). Bukan pentest/DAST eksternal.
Konteks: self-hosted single-tenant, multi-admin semua admin penuh tanpa RBAC
(keputusan produk), Docker di belakang Cloudflare Tunnel.

## Ringkasan per kategori

| Kategori | Status | Temuan utama | Severity |
|---|---|---|---|
| A01 Broken Access Control | Diperbaiki | Tanpa CSRF token (87 route mutasi); bypass ownership playlist via streams/schedules | Sedang |
| A02 Cryptographic Failures | Diperbaiki | Secret plaintext di DB (stream key, token YouTube, API key AI); preset RTMP tanpa TLS | Sedang (Tinggi bila DB/backup bocor) |
| A03 Injection | Diperbaiki sebagian | SQL/command injection bersih; stored XSS sisa di audio.ejs; CSV formula; flash JS string | Sedang (XSS) |
| A04 Insecure Design | Sebagian | Tanpa kuota/rate limit import & AI; jendela first-run setup; password min 6 | Rendah–Sedang |
| A05 Security Misconfiguration | Diperbaiki | Tanpa security header; X-Powered-By; port bind 0.0.0.0; error bocor pesan internal | Sedang |
| A06 Vulnerable Components | Aman dengan catatan | Trivy gate CI hijau; image hasil build belum discan; action/base image belum pin SHA/digest | Rendah |
| A07 Auth Failures | Baik | Rate limit login/setup, session_version, regenerate; idle timeout belum ada; timing enumeration | Rendah |
| A08 Software/Data Integrity | Sebagian | Installer curl\|bash dari branch main tanpa checksum; tanpa cosign/provenance | Sedang |
| A09 Logging/Monitoring | Diperbaiki sebagian | Kode OAuth tercatat di log akses; audit log admin hampir tidak ada; stream key di argv ffmpeg | Sedang (log OAuth) |
| A10 SSRF | Diperbaiki | Import URL sudah kuat (urlGuard); ffmpeg tanpa protocol whitelist = SSRF via konten media | Sedang |

Tidak ada temuan Kritis yang bisa dieksploitasi dari internet tanpa login.

## Yang diperbaiki dalam audit ini

1. **CSRF token per sesi** (`src/csrf.js`, `public/js/csrf.js`): semua
   POST/PUT/DELETE wajib token via hidden field form (68 form), header
   `x-csrf-token` untuk fetch/XHR, query `_csrf` untuk multipart.
   Terverifikasi runtime: POST tanpa token 403, dengan token 200.
   Catatan: token multipart lewat query bisa masuk history browser;
   log akses kini membuang query string sehingga tidak masuk log.
2. **Enkripsi secret at-rest AES-256-GCM** (`src/secretBox.js`): stream key,
   access/refresh token YouTube, API key AI. Kunci turunan `ENCRYPTION_KEY`
   atau `SESSION_SECRET`. Format `enc:v1:...`, migrasi plaintext lama
   otomatis saat boot, gagal dekripsi = pesan jelas bukan crash.
   Terverifikasi: nilai DB bukan plaintext, baris legacy terenkripsi
   sesudah restart. Perlindungan ini untuk skenario DB/backup bocor
   tanpa `.env`; penyerang dengan akses host penuh tetap bisa membaca.
3. **Security header global**: CSP (kompromi `unsafe-inline` untuk
   script/style karena inline handler di EJS; manfaat utama
   frame-ancestors/base-uri/form-action/object-src), X-Frame-Options DENY,
   nosniff, Referrer-Policy, Permissions-Policy, HSTS hanya saat HTTPS,
   `x-powered-by` dimatikan. Error 500 production generik.
4. **Compose bind `127.0.0.1`** default (`BIND=0.0.0.0` untuk LAN, sadar
   risiko), `cap_drop: ALL`, `no-new-privileges`.
5. **Log akses tanpa query string** (kode OAuth tidak lagi tercatat).
6. **Audit log admin** (`src/audit.js`): login sukses, logout, buat/hapus/
   reset user, ganti password, simpan AI settings, disconnect YouTube.
7. **Stored XSS audio.ejs** di-escape; flash message via JSON.stringify;
   CSV export anti formula injection.
8. **ffmpeg/ffprobe `-protocol_whitelist file`** di semua input lokal
   (muxing pipe: `file,pipe`) — konten HLS/ffconcat jahat tidak bisa
   menarik URL/file di luar.
9. **Ownership playlist** ditegakkan di streams create/edit (termasuk
   title/thumbnail playlist), schedules, dan daftar playlist di halaman
   stream terfilter per user.
10. **Open redirect** Referer/body redirect lewat `safeRedirectPath`.
11. Preset YouTube/Twitch jadi `rtmps://`; allowlist preset x264 dan
    regex bitrate; cap chunked upload 5 GB; `getAccounts()` allowlist
    kolom (token tidak ke view); file DB/sessions dan `.env` mode 0600.

## Sisa risiko / belum diperbaiki

- **A08 installer**: `curl | bash` dari branch `main`, compose dari `main`,
  image tanpa verifikasi digest/cosign, CI provenance/sbom mati, action
  dan base image belum pin SHA/digest, Trivy hanya scan filesystem bukan
  image. Rencana bertahap: pin compose ke tag rilis, cosign keyless,
  scan image, pin SHA/digest.
- **A04 kuota**: import URL/AI/upload belum rate limit per user dan belum
  ada reservasi disk global; admin (atau sesi terbajak) bisa menghabiskan
  disk/CPU/biaya AI. Cap per file sudah ada.
- **First-run setup**: siapa pun yang mencapai `/setup` sebelum pemilik
  jadi admin pertama. Pasang dan setup segera; setup token belum ada.
- **Session**: maxAge 7 hari tanpa idle timeout; cookie `secure` hanya
  saat `NODE_ENV=production` (compose menyetelnya; di belakang proxy
  perlu `TRUST_PROXY` benar agar cookie terkirim).
- **Password** minimum 6 karakter; login user tak ditemukan tanpa bcrypt
  (timing enumeration); reset password CLI belum menaikkan session_version.
- **Stream key di argv ffmpeg** terlihat `ps` di host yang sama
  (log sudah diredaksi). Mitigasi penuh tidak didukung ffmpeg untuk RTMP.
- **Import audio/gambar** cap ukuran/ekstensi belum setara upload;
  file gagal probe belum selalu dihapus.
- CSP masih `unsafe-inline`; CSP ketat butuh refactor inline handler.
- IDOR antar admin untuk resource selain playlist adalah keputusan
  produk multi-admin penuh, bukan temuan; jangan beri akun ke orang
  yang tidak dipercaya penuh.
