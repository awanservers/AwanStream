# YouTube — Setup Guide

Panduan setup OAuth credentials di Google Cloud Console untuk fitur YouTube di AwanStream: upload video dan event live otomatis (termasuk rotasi judul/thumbnail dari jadwal).

Cara utama memasang kredensialnya adalah **form di halaman YouTube panel**
(tanpa edit file, tanpa restart). File `.env` tetap didukung sebagai
fallback untuk instalasi lama.

---

## Prasyarat

- Akun Google (yang sama dengan channel YouTube tujuan)
- Channel YouTube (kalau belum ada, buat dulu di [studio.youtube.com](https://studio.youtube.com))
- Domain sendiri untuk panel (mis. `panel.domain-anda.com` dengan HTTPS)
  yang kepemilikannya bisa Anda verifikasi di Google Search Console —
  wajib untuk Branding sebelum app dipublish (langkah 5)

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

### 3. Google Auth Platform: Get started + Data access

Wajib sebelum bikin OAuth client. Menu lama "OAuth consent screen"
sudah digantikan **Google Auth Platform**.

1. Sidebar → **Google Auth Platform** → **Get started**
2. Isi **App name** (mis. `AwanStream`) dan **User support email**
   (email Anda; alamat ini tampil di layar persetujuan Google)
3. **Audience**: pilih **External**
4. Isi **Contact email**, setujui kebijakan, klik **Create**
5. Menu **Data access** → **Add or remove scopes** → cari & centang:
   - `youtube.upload`
   - `youtube.readonly`
   - `youtube.force-ssl` (wajib untuk event live otomatis: membuat/mengikat/menyiarkan/menutup live broadcast)
6. Klik **Update**

> Scope YouTube hanya muncul di daftar bila **YouTube Data API v3**
> sudah diaktifkan (langkah 2).

### 4. Buat OAuth Client

1. **Google Auth Platform** → **Clients** → **Create Client**
2. Application type: **Web application**
3. Name: `AwanStream Web Client`
4. **Authorized redirect URIs** → tambahkan alamat callback panel
   Anda. Form kredensial di halaman YouTube panel menampilkan alamat
   persisnya (terisi otomatis dari alamat panel yang sedang Anda
   buka), contoh:
   - Untuk dev lokal: `http://localhost:8080/youtube/callback`
   - Untuk VPS/domain: `https://panel.domain-anda.com/youtube/callback`
5. Klik **Create**
6. **Client Secret hanya ditampilkan sekali** saat client dibuat:
   langsung salin Client ID + Client Secret, atau klik
   **Download JSON** dan simpan baik-baik.

### 5. Branding (App domain) lalu Publish

App External yang dipublish (**In production**) wajib punya link
App domain di menu **Branding**. AwanStream sudah menyediakan tiga
halaman publik tanpa login untuk ini — ganti `panel.domain-anda.com`
dengan domain panel Anda sendiri:

| Kolom Branding | Isi |
| --- | --- |
| Authorized domains | `panel.domain-anda.com` |
| Application home page | `https://panel.domain-anda.com/about` |
| Application privacy policy link | `https://panel.domain-anda.com/privacy` |
| Application terms of service link | `https://panel.domain-anda.com/terms` |

Syarat dari Google:

- Homepage harus di **domain terverifikasi milik Anda sendiri**,
  menjelaskan fungsi app, tidak boleh hanya halaman login, dan harus
  menautkan privacy policy yang sama. Halaman `/about` memenuhi ini.
- Privacy policy harus di domain yang sama dan menjelaskan akses,
  pemakaian, penyimpanan, dan pembagian data Google. Itu isi
  `/privacy`.
- **Authorized domains harus diverifikasi kepemilikannya** lewat
  [Google Search Console](https://search.google.com/search-console)
  dengan akun yang menjadi **owner/editor** project Google Cloud ini.
  Verifikasi domain di Search Console dulu (mis. lewat DNS), baru
  simpan Branding.
- Form kredensial di halaman YouTube panel menampilkan keempat nilai
  di atas persis dari alamat panel yang sedang Anda buka (buka panel
  lewat domain publiknya, bukan localhost), jadi tinggal salin.

Sesudah Branding tersimpan: menu **Audience** → **Publish app**
sampai statusnya **In production**.

> **Jangan biarkan status Testing.** Di status Testing, izin/refresh
> token channel **kedaluwarsa dalam 7 hari** — koneksi YouTube akan
> putus tiap minggu dan jadwal live ikut gagal. Testing juga hanya
> mengizinkan akun yang didaftarkan sebagai test user.
>
> **Publish ≠ verifikasi Google.** Publish (In production) adalah
> langkah Anda sendiri di menu Audience dan wajib supaya token tidak
> kedaluwarsa 7 hari. Verifikasi brand/scope adalah peninjauan Google
> dan **tidak wajib untuk pemakaian sendiri**; konsekuensinya hanya
> peringatan "Google hasn't verified this app" saat login dan batas
> total **100 pengguna** untuk app yang belum terverifikasi.

### 6. Isi form kredensial di panel (cara utama)

1. Buka halaman **YouTube** di panel AwanStream.
2. Di kartu **Kredensial OAuth Google**, tempel **Client ID** dan
   **Client Secret** dari langkah 4.
3. **Redirect URI** sudah terisi otomatis dari alamat panel yang sedang Anda
   buka — pastikan alamat yang sama persis sudah didaftarkan di langkah 4.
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
> langkah 4 (case-sensitive, slash sensitive, path persis `/youtube/callback`).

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

### 7. Connect Account

1. Buka halaman **YouTube** di panel
2. Klik **Login dengan YouTube**
3. Browser akan redirect ke halaman consent Google
4. Login dengan akun yang punya channel target
5. Kalau muncul warning "Google hasn't verified this app" — klik **Advanced** → **Go to AwanStream (unsafe)**. Ini wajar untuk app In production yang belum melewati verifikasi Google (publish tidak sama dengan verifikasi), dan aman karena ini app Anda sendiri.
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
Periksa menu **Audience**: status harus **External** dan **In
production** (bukan Testing — di Testing hanya test user terdaftar
yang boleh login, dan izinnya kedaluwarsa 7 hari). Pastikan juga Anda
login dengan akun Google yang punya channel tujuan.

### "Google hasn't verified this app" / app not verified
Wajar untuk app In production yang belum melewati verifikasi
brand/scope Google; verifikasi itu tidak wajib untuk pemakaian
sendiri. Klik **Advanced** → **Go to AwanStream**. Aman karena app ini
punya Anda sendiri. App yang belum terverifikasi dibatasi total 100
pengguna.

### Koneksi channel putus tiap ±7 hari
Status app masih **Testing**: refresh token kedaluwarsa 7 hari di
status itu. Selesaikan **Branding** (langkah 5), lalu **Audience →
Publish app** sampai In production, kemudian hubungkan ulang channel
sekali di halaman YouTube panel.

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
Data access (langkah 3) bila Google memintanya. Token baru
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

Untuk app External, **publish** (Audience → Publish app, status In
production) wajib supaya izin channel tidak kedaluwarsa 7 hari seperti
di status Testing — lihat langkah 5 (Branding + Publish). Verifikasi
brand/scope Google adalah proses terpisah (peninjauan Google, bisa
beberapa minggu) dan tidak wajib untuk pemakaian sendiri; tanpa
verifikasi, app dibatasi total 100 pengguna dan layar persetujuan
menampilkan peringatan app belum terverifikasi.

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
