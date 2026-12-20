# YouTube — Setup Guide

Panduan setup OAuth credentials di Google Cloud Console untuk fitur YouTube di AwanStream: upload video dan event live otomatis (termasuk rotasi judul/thumbnail dari jadwal).

Cara utama memasang kredensialnya adalah **form di halaman YouTube panel**
(tanpa edit file, tanpa restart). File `.env` tetap didukung sebagai
fallback untuk instalasi lama.

---

## Prasyarat

- Akun Google (yang sama dengan channel YouTube tujuan)
- Channel YouTube (kalau belum ada, buat dulu di [studio.youtube.com](https://studio.youtube.com))

---

## Langkah-langkah

### 1. Buat Google Cloud Project

1. Buka [Google Cloud Console](https://console.cloud.google.com/)
2. Klik dropdown project di header → **New Project**
3. Nama: `AwanStream` (atau bebas), klik **Create**
4. Tunggu beberapa detik, lalu pilih project tersebut

### 2. Aktifkan YouTube Data API v3

1. Sidebar → **APIs & Services** → **Library**
2. Cari **YouTube Data API v3**
3. Klik → **Enable**

### 3. Setup OAuth Consent Screen

Wajib sebelum bikin OAuth client.

1. **APIs & Services** → **OAuth consent screen**
2. User type: pilih **External**, klik **Create**
3. Isi form:
   - App name: `AwanStream`
   - User support email: email kamu
   - Developer contact: email kamu
4. **Save and Continue**
5. **Scopes** → klik **Add or Remove Scopes** → cari & centang:
   - `youtube.upload`
   - `youtube.readonly`
   - `youtube.force-ssl` (wajib untuk event live otomatis: membuat/mengikat/menyiarkan/menutup live broadcast)
6. **Save and Continue**
7. **Test users** → klik **Add Users** → tambahkan email Google kamu (yang punya channel)
8. **Save and Continue** → **Back to Dashboard**

> Selama app status "Testing", hanya test users yang bisa connect. Cukup untuk personal use.

### 4. Buat OAuth Client ID

1. **APIs & Services** → **Credentials**
2. Klik **Create Credentials** → **OAuth client ID**
3. Application type: **Web application**
4. Name: `AwanStream Web Client`
5. **Authorized redirect URIs** → klik **Add URI**, isi alamat callback panel
   Anda. Form kredensial di halaman YouTube panel menampilkan alamat persisnya
   (terisi otomatis dari alamat panel yang sedang Anda buka), contoh:
   - Untuk dev lokal: `http://localhost:8080/youtube/callback`
   - Untuk VPS/domain: `https://your-domain.com/youtube/callback`
6. Klik **Create**
7. Copy **Client ID** dan **Client Secret** dari modal yang muncul

### 5. Isi form kredensial di panel (cara utama)

1. Buka halaman **YouTube** di panel AwanStream.
2. Di kartu **Kredensial OAuth Google**, tempel **Client ID** dan
   **Client Secret** dari step 4.
3. **Redirect URI** sudah terisi otomatis dari alamat panel yang sedang Anda
   buka — pastikan alamat yang sama persis sudah didaftarkan di step 4.
4. Klik **Simpan Kredensial**. Langsung berlaku, **tanpa restart**.

Client Secret disimpan terenkripsi di database dan tidak pernah ditampilkan
lagi di panel. Status di kartu itu menunjukkan sumber kredensial yang aktif
(panel / `.env` / belum diset) dengan Client ID tersamar. Kredensial panel
bisa diganti kapan saja lewat form yang sama, atau dihapus dengan tombol
**Hapus Kredensial Panel** (sesudah itu panel kembali memakai `.env` bila
ada, atau belum diset). Mengganti Client ID ke aplikasi Google lain saat
channel sudah terhubung bisa membuat channel lama perlu dihubungkan ulang;
token lama tidak dihapus otomatis.

> **Penting:** Redirect URI harus **persis sama** dengan yang didaftarkan di
> step 4 (case-sensitive, slash sensitive, path persis `/youtube/callback`).

#### Alternatif: `.env` (fallback)

Instalasi lama yang sudah memakai `.env` tetap jalan tanpa diubah. Untuk
memasang lewat `.env`, edit file `.env` di root project lalu restart:

```env
YOUTUBE_CLIENT_ID=your-id.apps.googleusercontent.com
YOUTUBE_CLIENT_SECRET=GOCSPX-your-secret
YOUTUBE_REDIRECT_URI=http://localhost:8080/youtube/callback
```

Bila kredensial panel dan `.env` sama-sama ada, yang dipakai adalah
kredensial **panel**.

### 6. Connect Account

1. Buka halaman **YouTube** di panel
2. Klik **Login dengan YouTube**
3. Browser akan redirect ke halaman consent Google
4. Login dengan akun yang punya channel target
5. Kalau muncul warning "Google hasn't verified this app" — klik **Advanced** → **Go to AwanStream (unsafe)**. Ini wajar untuk app dalam status Testing, aman karena ini app kamu sendiri.
6. Setujui akses (upload + read channel info + kelola live broadcast)
7. Browser redirect kembali ke `/youtube/callback` → AwanStream dapat token → status berubah jadi **Connected**

---

## Verifikasi

Setelah connect, halaman `/youtube` akan menampilkan:
- ✅ Channel name
- ✅ Channel ID
- ✅ Connected timestamp
- ✅ Disconnect button

---

## Troubleshooting

### "Error 400: redirect_uri_mismatch"
Redirect URI yang aktif (lihat status di kartu Kredensial OAuth Google —
dari panel atau `.env`) tidak match dengan yang di Google Cloud Console. Cek:
- Protokol (http vs https)
- Port (8080 vs port lain)
- Trailing slash (jangan ada)
- Path (`/youtube/callback` exact)

### "Error 403: access_denied"
Email kamu belum di-add sebagai test user (lihat step 3 nomor 7).

### "OAuth consent screen 'app not verified'"
Wajar untuk Testing mode. Klik **Advanced** → **Go to AwanStream**. Aman karena app ini punya kamu sendiri.

### Token expired / refresh failed
- Coba **Disconnect** lalu **Connect** lagi
- Refresh token bisa di-revoke oleh Google kalau:
  - 6 bulan tidak dipakai
  - User revoke manual di [Google Account permissions](https://myaccount.google.com/permissions)
  - Password Google diubah

### Channel lama bertanda "perlu tautkan ulang"
Channel yang terhubung sebelum fitur event otomatis hanya punya izin
`youtube.upload` + `youtube.readonly`, belum `youtube.force-ssl`. Panel
menandainya "perlu tautkan ulang" di halaman YouTube dan di pilihan
channel form jadwal, dan jadwal event untuk channel itu ditolak dengan
pesan jelas. Perbaikannya: di halaman YouTube hubungkan lagi channel
yang sama (tombol Connect/Hubungkan) dan setujui izin baru di halaman
consent Google. Pastikan `youtube.force-ssl` sudah ditambahkan di
OAuth consent screen (langkah 3) bila Google memintanya. Token baru
menggantikan token lama; jadwal yang sudah tersimpan tidak perlu
dibuat ulang.

### Quota limit
- Default quota: **10,000 units/hari** per project
- Upload video = ~1,600 units
- Maksimal ~6 video/hari di default quota
- Satu event live otomatis memakai beberapa panggilan API (buat
  broadcast/stream, bind, thumbnail, transition, complete); bila kuota
  habis, jadwal gagal dengan pesan kuota yang jelas sebelum RTMP jalan
  dan pembuatan event tidak dicoba ulang otomatis. Pengecualian:
  pembersihan broadcast yang gagal karena kuota dicoba lagi dengan
  backoff persisten (mulai 30 menit) sampai broadcast terbukti
  bersih, dan event baru tidak dibuat di atasnya
- Thumbnail rotasi event otomatis hanya bisa JPG/PNG/GIF maks 2 MB
  (batas `thumbnails.set`); grup berisi WEBP/SVG/BMP atau gambar
  lebih besar ditolak saat jadwal disimpan
- Reset jam **00:00 Pacific Time** (= 15:00 WIB)
- Request quota increase di [Google Cloud Console quota page](https://console.cloud.google.com/iam-admin/quotas) kalau perlu

---

## Production deployment notes

Kalau pakai VPS dengan domain & HTTPS:

1. Buka panel lewat domain itu, lalu simpan ulang form kredensial di halaman
   YouTube — Redirect URI terisi otomatis `https://your-domain.com/youtube/callback`
   (atau edit manual di form). Tanpa restart.
2. Daftarkan redirect URI yang sama persis di Google Cloud Console.
   (Cara `.env`: update `YOUTUBE_REDIRECT_URI` lalu restart app.)

Untuk production yang serious (publish app, bukan testing):
- Submit OAuth consent screen for verification (proses Google review, bisa beberapa minggu)
- Tanpa verification, max 100 test users

---

## Security

- Client Secret itu **secret** — jangan commit ke git dan jangan dibagikan.
  Lewat form panel ia disimpan terenkripsi (AES-256-GCM) di SQLite dan tidak
  pernah ditampilkan lagi; lewat `.env` file itu sudah di-`.gitignore`
- Refresh token channel juga disimpan terenkripsi di SQLite
  (`db/awanstream.db`, di-`.gitignore`); jaga file database dan
  `SESSION_SECRET`/`ENCRYPTION_KEY` baik-baik — tanpa secret itu, kredensial
  dan token tersimpan tidak bisa didekripsi dan harus dimasukkan/dihubungkan
  ulang
