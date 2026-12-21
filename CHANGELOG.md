# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Rilis ditandai tag `vX.Y.Z`; CI menerbitkan image Docker
`ghcr.io/awanservers/awanstream:X.Y.Z` (multi-arch amd64+arm64) dan halaman
GitHub Release dari entri changelog versi tersebut.

## [Unreleased]

## [0.2.33] - 2026-12-21

### Added
- **Halaman publik /about, /privacy, /terms + panduan OAuth Google Auth Platform**: tiga halaman tanpa login (homepage app yang menjelaskan fungsi live RTMP terjadwal + integrasi YouTube dan menautkan privacy/terms, kebijakan privasi self-hosted yang merinci scope `youtube.upload`/`youtube.readonly`/`youtube.force-ssl`, token terenkripsi di server operator, dan cara memutuskan koneksi, serta syarat pakai) supaya Branding app OAuth External bisa diisi dan app bisa dipublish In production. Panduan di halaman YouTube panel dan `docs/youtube-setup.md` diganti dari versi lama OAuth consent screen/Testing/test user menjadi Google Auth Platform sekarang (Get started, Data access + Update, Clients → Create Client, Client Secret tampil sekali) ditambah langkah Branding sebelum Publish: panel menampilkan Authorized domains + URL `/about`/`/privacy`/`/terms` persis dari alamat panel yang sedang dibuka, verifikasi kepemilikan domain di Search Console oleh owner/editor project, lalu Audience → Publish app; peringatan Testing = izin kedaluwarsa 7 hari, dan publish dibedakan dari verifikasi brand/scope Google (tidak wajib untuk pemakaian sendiri, app belum terverifikasi dibatasi 100 pengguna).

## [0.2.32] - 2026-12-20

### Added
- **Penjaga koneksi YouTube**: channel tertaut kini dicek di latar tiap 6 jam (cek pertama sesudah jeda boot 60 detik, tidak menghalangi startup), bukan hanya saat halaman YouTube dibuka/upload/jadwal live mulai. Token dicabut/kedaluwarsa atau kredensial OAuth berubah ditandai mati persisten per channel (status + waktu cek terakhir + alasan ringkas tanpa secret); gangguan sesaat (jaringan, timeout, kuota, 5xx) tidak menandai mati dan tidak alarm, dicoba lagi siklus berikut. Channel mati muncul di lonceng notifikasi topbar ("perlu tautkan ulang", ikut badge) dan badge halaman YouTube dari sumber yang sama, lalu hilang sesudah koneksi valid lagi/ditautkan ulang. Tanpa channel tertaut atau kredensial belum diset, penjaga diam tanpa error.

## [0.2.31] - 2026-12-20

### Added
- **Form kredensial OAuth YouTube di panel**: Client ID, Client Secret, dan Redirect URI kini diisi langsung di halaman YouTube (Redirect URI terisi otomatis dari alamat panel yang sedang dibuka dan bisa diedit), tanpa perlu edit `.env` + restart. Client Secret disimpan terenkripsi (AES-256-GCM, mekanisme secret yang sama dengan stream key/token), tidak pernah ditampilkan lagi di panel/log, dan perubahan langsung berlaku untuk Login dengan YouTube, upload, validasi, dan event live. Status sumber kredensial tampil jelas (aktif dari panel / aktif dari `.env` / belum diset, Client ID tersamar); kredensial panel didahulukan dan `.env` tetap jadi fallback, termasuk sesudah kredensial panel dihapus. Mengganti Client ID saat channel sudah terhubung diberi peringatan bahwa channel lama mungkin perlu dihubungkan ulang; token lama tidak dihapus otomatis.

## [0.2.30] - 2026-12-20

### Added
- **Event otomatis YouTube + rotasi aset judul/thumbnail di jadwal**: checkbox "Buat Event Otomatis di YouTube" kini aktif. Channel tujuan dipilih eksplisit di form buat/edit jadwal (wajib bila lebih dari satu channel terhubung; satu channel terpilih jelas dan tetap tersimpan eksplisit) dan divalidasi segar sebelum jadwal disimpan maupun dijalankan. Saat jadwal mulai, panel membuat live broadcast + ingestion stream lewat YouTube API, mengikatnya, memasang thumbnail, mengarahkan RTMP ke ingestion itu (stream key manual tidak dipakai), lalu transition ke live sesudah ingestion aktif; saat jadwal berhenti/selesai/di-pause/dibatalkan/dihapus, broadcast ditutup. Rotasi aset mengambil judul+thumbnail berikutnya dari grup terpilih tiap jadwal berjalan — berurutan dengan kursor persisten yang hanya maju sesudah event berhasil live (wrap di akhir), atau acak tanpa pengulangan langsung — dengan deskripsi/tags default mengisi item yang kosong; jalur manual (judul/deskripsi/tags/template) memakai service event yang sama. Kategori, privasi, dan deklarasi Konten AI diterapkan ke event. Run event persisten per occurrence membuat retry/restart tidak membuat event dobel dan broadcast sisa proses lama diselesaikan saat boot; kegagalan event membuat jadwal gagal jelas sebelum RTMP jalan, tanpa fallback diam-diam ke stream key manual dan tanpa memajukan kursor. Stream key ingestion tersimpan terenkripsi dan tidak pernah tampil di log/UI. Scope OAuth baru `youtube.force-ssl`: channel lama yang belum punya izin itu ditandai "perlu tautkan ulang" dan harus dihubungkan lagi sekali di halaman YouTube. Pola cepat/subset jadwal tetap "Belum Tersedia".

### Fixed
- **Event otomatis YouTube dituntaskan terhadap perilaku API nyata** (review fase 2 ronde 1): `scheduledStartTime` occurrence yang sudah lewat/tepat sekarang diberi buffer 5 menit ke masa depan (occurrence masa depan jauh tetap memakai waktunya) supaya tidak ditolak `invalidScheduledStartTime`; transition testing/live kini mempoll status broadcast (`testStarting`→`testing`, `liveStarting`→`live`, terbatas dengan backoff) dan run/kursor rotasi hanya ditandai live sesudah status live terbukti, pembersihan dari status transisi menunggu lalu complete, bukan delete yang pasti ditolak. Kegagalan pembersihan broadcast (kuota/transien) tidak lagi menjadi `failed` terminal di atas broadcast menggantung: run menjadi `cleanup_failed`/`complete_failed` aktif dengan `broadcast_id`, `last_error`, dan backoff persisten (mulai 5 menit, kuota 30 menit, dobel s.d. 6 jam) yang dicoba lagi tick/reconcile sesudah due, dan event baru tidak dibuat di atas broadcast lama yang belum bersih. Semua thumbnail grup rotasi divalidasi isi+ukuran saat simpan dan jalan (hanya JPG/PNG/GIF maks 2 MB, pesan menyebut item/format/ukuran; WEBP/SVG/BMP/>2 MB ditolak di depan), deskripsi/tags item judul legacy di atas batas YouTube (5000/500) juga ditolak. Template manual kini benar-benar mengisi kategori/privasi yang kosong: select form punya opsi terlihat "Ikut template / default" (label mengikuti template terpilih), jadi template Private/Gaming tidak lagi diam-diam menjadi Public/People & Blogs; pilihan eksplisit user tetap menang.
- **Redaksi kredensial RTMP dituntaskan untuk password berisi `/`+`@`+`/` dan delimiter kutip/kontrol** (review ronde 29 playlist/judul): password legacy gabungan seperti `rtmp://user:pa/ss@x/y@host/live` tidak lagi membocorkan fragmen tengahnya (`x/y`) ke log writer, tail log, endpoint log, maupun fallback kanonik — delimiter kini `@` terakhir sebelum slash terakhir untuk authority tidak sah, sehingga `pa/ss@host/live/key@x` tetap mempertahankan app/key-nya (`@` di segmen app ter-redaksi berlebih, yang aman). Keluarga yang sama dengan delimiter kutip tunggal/ganda, `<`, `>`, backtick, spasi, tab/newline/kontrol, backslash, serta `?`/`#` di dalam password (`user:pa'ss@host`) tidak lagi memotong token dan membocorkan sisa password, termasuk URL yang terpotong antar-chunk log ffmpeg di posisi mana pun dan stream key lama di tail log. Authority `host:port` sehat, `@` di path/key, URL sehat berkutip, dan teks log sesudahnya tetap dipertahankan; HTML hasil sanitasi dan pesan validasi tetap tidak pernah menampilkan password/stream key, dan definisi tanda orphan huruf kecil ronde 28 tidak regresi.
- **Redaksi kredensial URL RTMP dan definisi tanda gagal-stop disamakan** (review ronde 28 playlist/judul): password legacy berisi `@` mentah (`rtmp://user:p@ssw0rd@host/live`) tidak lagi bocor sebagian ke log — redaksi kini mengambil `@` terakhir sebelum slash path, termasuk password berisi `/` mentah pada URL legacy tak terparse (fallback kanonik meredaksi sama dan tetap dibedakan dari target bersih), kredensial percent-encoded, dan query/fragment; `@` di path/key serta authority `host:port` sehat dipertahankan, URL yang terpotong antar-chunk log ffmpeg tidak lagi bocor dua potongannya, dan HTML/endpoint log/pesan validasi tetap tidak pernah menampilkan password/stream key. Definisi tanda stream gagal dihentikan kini satu di semua tempat (query gerbang, daftar orphan, preserve/clear scheduler, handler edit/duplikat/resume/edit-stream, dan peringatan+tombol "Coba Hentikan Lagi" di UI): awalan case-insensitive ASCII, jadi tanda legacy huruf kecil tampil dengan tombol retry dan tetap memblokir selagi belum terbukti berhenti, lalu bersih sesudah terbukti berhenti — sebelumnya tampil tanpa peringatan/tombol tapi gerbang tetap menahan. Tiruan Unicode bukan tanda di mana pun.
- **Ekuivalensi endpoint RTMP dituntaskan: userinfo, IP numerik, dot-segment** (review ronde 27 playlist/judul): URL legacy ber-userinfo (`rtmp://user:pass@host/live2`) kini dianggap endpoint yang sama dengan URL bersihnya di semua gerbang anti double-push karena ffmpeg terbukti membuang userinfo di wire (app/tcUrl/publish identik) — sebelumnya stream kembar bersih lolos di atas key yang sama; bentuk kanonik juga tidak lagi membawa kredensial itu ke log/UI. Bentuk IP numerik `127.1`, `0x7f000001`, `2130706433`, `0177.0.0.1`, dan IPv6 terpetakan `[::ffff:127.0.0.1]` kini dikenali sebagai alamat yang sama, tanpa menebak DNS: bentuk tidak sah/tidak deterministik (`08.0.0.1`, `256.0.0.1`, `127.0.0.1.` bertitik akar), zone-id IPv6, dan `::1` vs `127.0.0.1` tetap dibedakan. Sebaliknya dot-segment di path (`./live2`, `live/../live2`) tidak lagi disamakan dengan `/live2` — ffmpeg mengirim app yang berbeda — dan URL berisi tab/whitespace di host tidak lagi disamakan dengan ejaan bersihnya karena ffmpeg gagal me-resolve-nya, jadi jadwal sehat tidak lagi terblokir URL bertanda yang tidak sah. Tanda gagal-stop yatim (stream sudah hilang) kini tampil di daftar jadwal dengan peringatan orphan dan tombol "Coba Hentikan Lagi" yang bekerja per-token, dan URL bertanda yang kosong/spasi saja kini sama-sama dianggap target tidak diketahui yang memblokir kandidat yang tidak terbukti berbeda sampai terbukti berhenti (dengan alasan jujur di log scheduler), bukan lagi kosong memblokir semua sedangkan spasi meloloskan semua.
- **Endpoint RTMP yang sama kini dikenali walau dieja beda** (review ronde 26 playlist/judul): `RTMP://A.RTMP.YOUTUBE.COM:1935/live2`, host bertitik akhir, dan `rtmps://…:443` kini dianggap endpoint yang sama dengan ejaan kanoniknya di semua gerbang anti double-push — tanda stream gagal dihentikan (start scheduler, buat jadwal/stream, start manual, insert lewat Edit Stream, duplikasi/resume), gerbang busy scheduler, dan cek bentrok jadwal — lewat satu helper kanonik bersama. Huruf besar/kecil di path dan stream key, percent-encoding, query/fragment legacy, dan port non-default tetap dibedakan persis karena tidak terbukti sama (userinfo legacy awalnya juga dibedakan, lalu ronde 27 membuktikan ffmpeg membuangnya di wire sehingga kini disamakan). Stream key bertanda yang tidak lagi bisa didekripsi (secret diganti/rusak) kini memblokir kandidat se-URL sampai terbukti berhenti, bukan lolos karena dianggap berbeda; tanda yatim yang stream-nya sudah hilang juga memblokir selagi manager masih mendorongnya dan berhenti memblokir sesudah terbukti berhenti.
- **Tanda stream gagal dihentikan kini juga memblokir start/create baru** (review ronde 25 playlist/judul): scheduler tidak lagi memulai jadwal kembar stream/stream-key sama — atau jadwal pending bertanda itu sendiri — selagi stream yang gagal dihentikan belum terbukti berhenti di kedua sisi (manager idle dan tidak ada baris stream running); jadwal ditunda tetap pending, tanda utuh, log jujur sekali, dan jalan lagi sesudah terbukti berhenti. Membuat jadwal baru (stream lama, stream baru ber-key sama, tombol jadwal di stream, insert lewat Edit Stream, stream baru yang langsung terjadwal/mulai sekarang), duplikasi/edit/resume jadwal kembar, dan start manual stream kembar/bertanda kini ditolak dengan pesan yang sama seperti resume dan tidak menyimpan/memulai apa pun. Hapus stream yang stop-nya gagal tidak lagi 500 polos: baris dipertahankan dengan laporan parsial jujur untuk dicoba lagi sesudah stream dihentikan manual.
- **Tanda stream gagal dihentikan kini persisten** (review ronde 24 playlist/judul): edit jadwal tidak lagi menghapus tanda itu selagi stream masih live (sebelumnya resume lolos di atas stream yang masih pushing), hapus jadwal yang di-pause dengan tanda itu kini mencoba menghentikan stream lagi dan mempertahankan baris+tanda dengan laporan parsial bila masih gagal atau dimiliki jadwal lain, duplikasi ditolak, resume memeriksa stream live sungguhan termasuk jadwal kembar ber-stream-key sama, scheduler mempertahankan/memasan tanda pada stop-nya sendiri yang gagal dan hanya membersihkannya sesudah stream terbukti berhenti. Kartu jadwal menampilkan peringatan + tombol "Coba Hentikan Lagi". Sekalian: ubah jam mulai sekali-jalan dengan waktu selesai tersimpan tidak terbaca kini ditolak minta diperbaiki, id legacy `0777`/`-0` dikanonikalisasi persis (sampah tetap ditolak), dan form edit jadwal tidak lagi terblokir validasi browser (required/step/min/max) saat menyimpan tanpa perubahan nilai tersimpan yang tidak terbaca — perubahan eksplisit tetap divalidasi ketat server.
- **Import/export CSV grup judul tidak lagi merusak data** (QA mayor playlist/judul 2026-12-18): deskripsi multi-baris dalam tanda kutip tetap satu judul (sebelumnya pecah jadi judul sampah), tanda kutip ganda (`""`) di-unescape dengan benar sehingga export → import stabil persis (jumlah dan isi sama, tidak mengganda tiap putaran), file titik-koma dari Excel locale Indonesia terparse sebagai tiga kolom, baris pertama judul asli yang diawali kata Judul/Title tidak lagi dibuang sebagai header, dan export kini memakai BOM UTF-8 agar Excel membaca judul non-ASCII dengan benar. Judul kosong ditolak, duplikat judul dalam satu grup ditolak/dilewati dengan pesan jelas (tidak diam-diam menggandakan), dan baris melebihi batas panjang menolak import utuh alih-alih dipotong diam-diam. File dengan kutip tak tertutup atau karakter sesudah kutip penutup kini menolak import utuh dengan pesan jelas (sebelumnya semua baris tergabung diam-diam jadi satu judul raksasa), judul/deskripsi/tags yang melebihi batas (100/5000/500) juga ditolak di tambah/edit judul manual — bukan dipotong diam-diam sampai duplikat lolos — judul literal yang diawali `'=`, `'@`, `'-`, `'+` kini roundtrip export → import persis, baris baru CRLF di dalam field berkutip dipertahankan apa adanya (sebelumnya berubah jadi LF saja), dan batas panjang import dihitung sesudah trim seperti tambah/edit manual sehingga padding spasi dalam kutip tidak lagi membuat baris sah ditolak.
- **Sync playlist muxing tidak bisa lagi mengosongkan isi**: sync ke 0 video/0 audio, daftar yang hilang, id sampah, atau id yang tidak ada/belum terverifikasi kini ditolak dengan error jelas sebelum data disentuh, sehingga isi lama tetap utuh (tidak terhapus sebagian). Edit muxing juga tidak bisa mengosongkan salah satu sisi, dan edit nama saja tidak lagi menghapus item.
- **Validasi tipe playlist tuntas**: tipe saat buat hanya whitelist sah (video/muxing/title/thumbnail), tipe tidak bisa diganti sesudah dibuat (edit/settings), judul hanya bisa masuk grup judul, gambar hanya grup thumbnail, video hanya playlist video/muxing, audio hanya muxing. Pada stream dan jadwal, `playlist_id` harus playlist video/muxing, `title_playlist_id` grup judul, dan `thumbnail_playlist_id` grup thumbnail — termasuk field rotasi grup judul/thumbnail di buat/edit stream maupun jadwal, kombinasi yang ikut terkirim bersama stream lama, kombinasi tersimpan stream legacy saat membuat/mengedit/melanjutkan (resume) jadwal dan lewat tombol jadwal di stream, duplikat jadwal, dan start stream legacy yang kombinasinya salah tipe; semuanya ditolak dengan pesan jelas, bukan diterima diam-diam atau error 500. Id playlist/rotasi yang terisi tapi bukan angka sah (non-angka, desimal, negatif, field berulang/array, objek) juga ditolak sebelum ada data yang ditulis di semua jalur itu — sebelumnya id sampah diam-diam dibuang jadi kosong, termasuk menghapus grup judul/thumbnail tersimpan saat edit stream sambil melaporkan sukses; field kosong tetap boleh untuk melepas grup dengan sengaja. Pause jadwal legacy tetap selalu boleh.

- **Token sampah di daftar id, audio hantu, dan boolean sampah ditolak tuntas** (review ronde 3 playlist/judul): daftar video/audio playlist (buat/edit/sync muxing/tambah video) dan hapus massal judul kini menolak utuh token null/kosong/array bersarang/boolean/objek/desimal/negatif/`1e3` sebelum data disentuh — sebelumnya sync `[null]` mengosongkan playlist sambil melaporkan sukses, hapus massal memfilter sampah diam-diam sampai hitungan terhapus bohong dan `1e3` benar-benar menghapus judul id 1000; hanya daftar kosong `[]` utuh yang berarti kosong dengan sengaja (uncheck-all tetap bisa), dan hitungan hapus massal kini dari baris yang benar-benar terhapus. `audio_id` yang tidak ada/belum terverifikasi ditolak sebelum simpan di buat/edit stream dan semua jalur jadwal (buat stream baru/lama, edit, resume, duplikat, tombol jadwal) — sebelumnya tersimpan sukses dan baru gagal saat start; pause/hapus jadwal tetap selalu boleh. Tarik gambar thumbnail menolak `image_id` sampah/berulang (`1e3` tidak lagi menambah gambar 1000), `reuse_stream_id` yang tidak ditemukan ditolak walau stream key ikut terisi, dan pilihan boolean (shuffle/loop playlist, loop video, re-encode, jadwal, mulai sekarang, event otomatis) hanya menerima 1/true/0/false/kosong — `banana` dan teks `false` tidak lagi tersimpan sebagai 1.
- **Id path sampah, field hantu yang ditelan, enum first-wins, dan notice sukses bohong ditutup** (review ronde 4 playlist/judul): id di URL kini digit-saja di semua router (playlist/judul/thumbnail/item, stream, jadwal, video, audio, gambar, riwayat, user, channel/video/upload YouTube) — `/playlists/1e3/delete`, `/streams/1e3/delete`, `/schedules/1e3/delete` dan pola edit/settings/sync/start/toggle/duplicate/cancel/export/log yang sama tidak lagi menghapus/mengubah baris id 1000 lewat `Number()`/affinity SQLite; `1.5`, `-5`, `+5`, `0x10`, dan spasi juga "tidak ditemukan", id sah tetap jalan termasuk pause/stop/delete. Field form yang dikenal tapi tidak diterapkan di jalur itu kini divalidasi sebelum tulis/aktifkan: referensi hantu (`video_id=99999` bersama stream lama, `reuse_stream_id`/`audio_id` hantu), boolean sampah (`shuffle`/`loop_playlist`/`loop_video`/`auto_youtube_event`/`start_now` = `banana`), dan enum sampah ditolak di buat/edit/duplikat/resume jadwal serta buat/edit/start stream — sebelumnya jadwal/stream terbuat atau aktif kembali sambil field itu ditelan diam-diam; pause/stop/cancel dengan field sampah tetap boleh. Enum yang terisi harus satu nilai whitelist persis (`playlist_mode`, tipe playlist, platform, mode audio, privasi, kategori YouTube, mode rotasi aset, tipe/mode jadwal): bentuk objek `playlist_mode[x]=acak` tidak lagi tersimpan kosong, field berulang tidak lagi first-wins, dan `type[x]=title` tidak lagi terbuat sebagai playlist video; kosong/absen tetap default. Terakhir, edit/hapus judul, hapus thumbnail/item, hapus/stop/log stream, dan hapus playlist/jadwal/riwayat/template dengan id hantu kini error "tidak ditemukan" dari cek hasil update/delete, bukan notice sukses.

- **Field hantu/sampah ditutup tuntas di semua jalur mutasi** (review ronde 5–6 playlist/judul): daftar id hapus/normalisasi massal audio/gambar kini strict (`1e3` tidak lagi menghapus id 1000, pilihan semua-hantu jadi error bukan sukses 0), referensi playlist/rotasi dan daftar id divalidasi juga di semua POST playlist serta hapus stream/jadwal, cek field upload thumbnail berjalan sesudah multipart terparse (sebelumnya mati), token sampah `repeat_days` dan field numerik (`audio_volume`/`video_bitrate`/`keyframe_interval`/`duration_hours`) tidak lagi tersimpan sebagai default diam-diam, pindah item di tepi daftar dan batal audio hantu jadi error jelas, dan id channel di body disconnect YouTube tidak lagi diabaikan. Ronde 6 menutup sisanya: semua handler mutasi audio/gambar/video (pindah folder, buat/rename folder, import URL, rename/edit, normalize/analyze, chunked init/finalize) dan YouTube (validate/resume) kini memanggil validator pusat sebelum mutasi/job dimulai — field hantu/sampah yang ikut terkirim menolak utuh, file multipart yang ditolak dihapus; kepemilikan grup playlist wajib dicek di semua pemanggil (grup admin lain tidak lagi lolos lewat bulk-delete), id hantu di `ids`/`item_ids`/`id` ditolak kecuali endpoint bulk/disconnect yang melaporkan hitungan jujur, `folder_id` salah tipe folder ditolak per endpoint, dan field dikenal di query string POST ikut divalidasi. Deklarasi Konten AI kini menyimpan nilai boolean terparse persis (`is_ai_content=true` tersimpan 1 di template dan upload, penanda `is_ai_content_present` sampah ditolak alih-alih memaksa bukan-AI), `category_id` hanya whitelist kategori YouTube asli (999 ditolak), dan `video_bitrate` dibatasi rentang masuk akal 100k–50M (`999999M` ditolak). Pause/stop/cancel dengan field sampah tetap selalu boleh.
- **Login/setup tidak lagi membocorkan keberadaan data, folder/tipe asing dan fitur palsu-aktif ditutup** (review ronde 7 playlist/judul): validator field di login/setup kini hanya memeriksa bentuk field (boolean/enum/numerik/token id) tanpa cek database sebelum kredensial — password salah dengan `video_id` asli dan dengan `video_id=99999` kini menjawab persis sama (401 generik), begitu juga id user/folder/stream/jadwal/grup judul-thumbnail/rotasi/channel/template, status audio, serta tipe/kepemilikan grup; sebelumnya yang asli lolos ke cek password dan yang hantu ditolak "tidak ditemukan" sehingga orang tanpa login bisa memetakan isi panel. Field sampah di login/setup juga tidak lagi dihitung sebagai kegagalan password ke rate limiter (lockout password salah tetap bekerja), dan login/setup sah tetap jalan. `folder_id` asli tipe apa pun yang ikut terkirim ke endpoint tanpa folder (playlist non-thumbnail, stream, jadwal, YouTube, user, riwayat, profil, auth) kini ditolak, bukan ditelan sukses; `type` asing di endpoint bertipe juga ditolak (`type=video` di rename audio, `?type=video` di `audio/folders/create`, dan `type=audio` tidak lagi membuat folder audio lewat `videos/folders/create`). Smart Stop di form jadwal yang sebelumnya aktif tapi tidak pernah dikonsumsi server kini ditandai "Belum Tersedia" dan dinonaktifkan seperti pola cepat: nilai sampah ditolak validasi numerik strict dan nilai positif ditolak jujur di buat/edit/duplikat/resume jadwal (pause tetap selalu boleh); audit field yang sama menemukan Unlist Replay dan "Buat siaran YouTube otomatis (pakai API)" di stream, keduanya kini juga dinonaktifkan berbadge dan ditolak jujur bila dipaksakan lewat request.

- **Playlist/folder legacy tanpa tipe kini terlihat dan bisa dipakai, edit tipe tak dikenal ditolak jujur** (review ronde 10 playlist/judul): baris lama dengan `type=''`/NULL (dari sebelum kolom tipe ada) kini dinormalisasi sekali saat boot di migrasi skema menjadi tipe `video` — sebelumnya playlist legacy tidak tampil di daftar/hitungan/dropdown stream & jadwal dan ditolak sebagai sumber stream/jadwal, dan folder legacy tidak terlihat serta tidak bisa di-rename; migrasi idempotent dan tidak menyentuh tipe sah lain maupun tipe tak dikenal. Edit playlist yang tipenya di luar whitelist (mis. hasil edit manual DB) kini ditolak di awal dengan pesan "tipe tidak dikenal" sebelum data disentuh — sebelumnya `video_ids`/`audio_ids` divalidasi lalu tidak diterapkan, nama berubah, isi tetap kosong, tapi dilaporkan sukses; settings disamakan, handler isi lain (tambah/pindah/hapus item, judul, thumbnail, bulk-delete, import/export) sudah menolak tipe asing, dan hapus playlist bertipe tak dikenal tetap boleh untuk bersih-bersih.
- **Inferensi tipe legacy kini dari isi sebenarnya, folder tipe tak dikenal bisa dibersihkan** (review ronde 11 playlist/judul): migrasi `type=''`/NULL tidak lagi memaksa semua jadi `video` — folder berisi gambar saja menjadi folder gambar, audio saja folder audio, video/kosong tetap video; playlist berisi judul saja menjadi grup judul, thumbnail saja grup thumbnail, audio saja atau video+audio menjadi muxing, video/kosong tetap video. Isi campuran yang ambigu (mis. folder video+audio, playlist judul+video) tidak ditebak: dikarantina sebagai tipe `unknown` (ditolak handler isi, isi utuh, bisa dihapus untuk bersih-bersih). Inferensi hanya menyentuh baris yang sebelumnya `''`/NULL — folder/playlist bertipe sah atau tak dikenal (`banana`) tidak lagi berubah tipe saat boot walau berisi audio (sebelumnya folder gambar/video/banana berisi audio lengket jadi folder audio tiap restart). Folder bertipe di luar whitelist kini bisa dihapus lewat endpoint hapus folder video (isinya dikembalikan ke tanpa folder, tidak ikut terhapus); folder bertipe sah tetap hanya bisa dihapus lewat endpoint tipenya sendiri, dan rename folder tak dikenal tetap ditolak.
- **DB lama tanpa kolom `type` sama sekali kini ikut terinferensi, kegagalan inferensi tidak lagi senyap** (review ronde 12 playlist/judul): sebelumnya instalasi yang tabel playlist/folder-nya belum punya kolom `type` mendapat semua baris lama terisi default `video` dari ALTER, sehingga playlist judul/thumbnail/muxing dan folder gambar/audio lama terdampar sebagai baris video kosong. Migrasi kini mencatat per tabel apakah kolom `type` baru ditambahkan dan menandai baris yang sudah ada sebagai kandidat inferensi isi yang sama (kosong/video tetap video, campuran ambigu dikarantina `unknown`); default ALTER tetap `video` sehingga baris baru sesudah migrasi — termasuk playlist dari folder yang insert-nya tanpa tipe — tetap video. Inferensi folder dan playlist kini transaksi terpisah: skema isi yang rusak di satu sisi (mis. tabel judul tanpa `playlist_id`) tidak lagi menggagalkan sisi lain diam-diam tiap boot — error-nya ter-log sekali per sisi, boot tidak crash, dan baris sisi yang gagal dibiarkan untuk dicoba lagi boot berikutnya sesudah skema diperbaiki.
- **Catatan keamanan jujur soal timing login dan hash bcrypt cost di atas 10**: aplikasi selalu membuat hash password cost 10, dan login user hantu/hash rusak/legacy di bawah cost 10 disamakan waktunya ke total kerja cost 10. Hash cost 11/12 hanya bisa masuk lewat import/edit manual database; password sah dengan hash seperti itu tetap bisa login (tidak dikunci), tetapi verifikasinya memang ~2x/~4x lebih lambat daripada login biasa sehingga bisa terfingerprint lewat timing — ini tradeoff yang diterima secara sadar (alternatifnya mengunci password sah atau membebani semua percobaan login, termasuk flood tanpa login, dengan kerja cost 12). Ganti password lewat panel untuk mengembalikan hash ke cost 10.

- **Mode playlist kini per-stream dan shuffle menghormati tanpa-loop**: `playlist_mode` (berurutan/acak/tanpa loop) tersimpan di stream masing-masing, bukan lagi mengubah baris playlist bersama yang dipakai stream lain; mode acak dengan loop mati (`loop=0`) berhenti sesudah semua item terputar sekali dan tidak mengulang dari awal — terverifikasi tes stream-routes/stream-engine.

### Known issues
- **Timeout insert event YouTube: hasil tidak diketahui** (fase 2): bila `liveBroadcasts.insert`/`liveStreams.insert` timeout atau putus tanpa respons, broadcast mungkin sempat terbuat di sisi YouTube tetapi `broadcast_id`-nya belum tercatat di panel, jadi panel tidak bisa membersihkannya otomatis. Permintaan itu sengaja tidak di-retry (insert non-idempotent, retry bisa membuat event dobel) dan event tidak dinyatakan live; pesan error run menyebut kemungkinan event yatim ini — periksa dan hapus manual di YouTube Studio bila ada. Pencarian broadcast terjadwal untuk pemulihan otomatis belum dibangun.
- **Event otomatis YouTube belum terverifikasi terhadap akun YouTube asli**: seluruh alur event/rotasi terverifikasi lewat tes stub API lokal; akun QA belum tertaut, jadi pembuatan broadcast/ingestion/transition sungguhan, kuota, dan perilaku channel asli belum terbukti. Sesudah rilis, tautkan ulang channel lama sekali (scope baru `youtube.force-ssl`) lalu uji satu jadwal rotasi pendek dan periksa hasilnya di YouTube Studio.
- **Varian encoding eksotis URL RTMP belum dikenali grammar redaksi/validasi** (diterima user 2026-12-20 sebagai minor, bukan pemblokir): bentuk prefix semi/percent yang diawali amp-entity cross — mis. ejaan setara `&colon&#38;semi;PASS` di posisi password/key — belum dikenali, sehingga password/key palsu pada bentuk eksotis itu dapat tampil apa adanya di surface terkait (log/UI/pesan validasi). URL RTMP normal dan varian encoding yang sudah ditangani ronde-ronde sebelumnya tetap ter-redaksi/tervalidasi seperti biasa. Loop review untuk varian ini dihentikan atas keputusan user; dicatat jujur di sini agar tidak dikira sudah tuntas.

## [0.2.29] - 2026-12-20

### Fixed
- **Upload YouTube diperbaiki menyeluruh** (QA mayor 2026-12-18): tombol upload di kartu/list video kini benar-benar membuka modal (sebelumnya tidak ada pemicu), dan form mengirim title/deskripsi/tag/privasi/kategori/channel/template/deklarasi Konten AI sebagai urlencoded (server juga menerima multipart lama) — sebelumnya field hilang karena multipart vs urlencoded sehingga pilihan user tidak pernah diterapkan. Privasi dikirim persis (private tetap private, public langsung publish, tidak diam-diam jadi unlisted) dan bila YouTube menerapkan privasi berbeda, panel menampilkan peringatan. Template kini diterapkan (deskripsi/tag/kategori/privasi/deklarasi AI; nama template bukan judul video) dan upload pergi ke channel yang dipilih, bukan channel terakhir; bila ada beberapa channel, pilihan wajib eksplisit.
- Upload kini resumable sungguhan mengikuti protokol YouTube (session URI + chunk Content-Range + query offset): koneksi putus atau server restart melanjutkan dari byte terakhir yang dikonfirmasi YouTube (sesi tersimpan terenkripsi), bukan mengulang dari nol; sesi kedaluwarsa dilaporkan jujur. Batal upload ikut membatalkan sesi di YouTube. Error kuota/batas upload/rate-limit dipetakan ke pesan jelas (429 di-retry backoff terbatas; rate-limit 403 dan kuota tidak di-retry); error file log tidak lagi bisa menjatuhkan proses.
- Koneksi channel divalidasi ke API (token harus milik channel tersimpan, statistik diperbarui dari API) — baris DB saja tidak lagi dianggap "connected". Exchange OAuth yang gagal mengambil channel tidak meninggalkan akun hantu dan tokennya dicabut. Disconnect mencabut token channel yang dimaksud; disconnect semua mencabut token tiap channel, dan channel yang revoke-nya gagal dipertahankan agar tetap bisa dicabut dari panel.
- Review lanjutan upload YouTube: validasi channel kini di-cache TTL untuk state invalid/unknown juga (halaman aset/profil tidak lagi tertahan timeout API per channel; paksa validasi lewat tombol Validasi Ulang), upload gagal yang bisa dilanjutkan tidak lagi tertutup riwayat sukses lama (tombol Lanjutkan + warning/error tampil di baris video sesudah reload), semua request resumable punya timeout dan kegagalan transien create/query/chunk di-retry backoff (kuota/auth tetap tidak), disconnect token tak terdekripsi mempertahankan baris dan dilaporkan gagal, session URI dibatasi https googleapis.com, analytics hanya menjumlah channel valid+segar dan subscriber tersembunyi tidak tampil 0, modal upload reset field antar-video, resume memvalidasi ulang akun.
- Review ronde 2 upload YouTube: chunk yang timeout tetapi offset terkonfirmasi YouTube terus maju tidak lagi membunuh upload lambat yang sah (counter kegagalan direset saat offset maju; pesan error tidak lagi mengklaim lanjut otomatis), body response yang stall sesudah header kena timeout/batal yang sama seperti koneksi macet (termasuk pengambilan access token), redirect dari session URI tidak pernah diikuti keluar allowlist googleapis, badge/dot/analytics/dropdown channel memakai satu syarat valid+segar+token terdekripsi, route upload/cancel menulis audit, dan handler async halaman video/profil/YouTube meneruskan error DB ke halaman 500, bukan menggantung.
- Review ronde 3 upload YouTube: counter kegagalan hanya direset bila offset terkonfirmasi melewati puncak tertinggi sesi (high-water mark) — offset yang osilasi mundur-naik ke titik sama kini mati terbatas, bukan loop ratusan PUT tanpa progres neto; state OAuth callback multibyte ditolak aman (perbandingan byte length, bukan crash `timingSafeEqual`); semua panggilan googleapis di luar upload (exchange `getToken`, revoke termasuk disconnect semua yang kini paralel) punya timeout terbatas; aturan retry disamakan di kode dan docs: 429 backoff terbatas, `rateLimitExceeded` 403 dan kuota (status apa pun) tidak di-retry.
- Review ronde 4 upload YouTube: error kuota/batas upload/auth yang datang berstatus 429/503 kini benar-benar tidak di-retry di create-session maupun query-offset (sebelumnya `retryable=false` kalah oleh cek status; 429 rate-limit dan 5xx generik tetap retry backoff terbatas), dan token dari `getToken` yang baru resolve sesudah timeout exchange dicabut di latar tanpa meninggalkan baris hantu — cleanup revoke yang timeout lalu gagal di server juga di-retry latar terbatas, bukan ditinggal hidup tanpa baris.
- Analytics YouTube tidak lagi mengarang jam tonton/pendapatan dari view count: yang ditampilkan hanya subscriber/video/views nyata dari statistik channel; jam tonton dan pendapatan dinyatakan tidak tersedia dari API/scope saat ini.

### Removed
- **Import dari Mega dan MediaFire dihapus tuntas** (keputusan user): downloader khusus kedua sumber itu, dependensi `megajs`, dan seluruh penyebutannya di UI/docs dibuang. URL Mega/MediaFire (termasuk domain resmi .io-nya, subdomain unduhannya, varian trailing dot berapa pun, dan redirect ke sana) kini ditolak dengan pesan jelas, bukan diam-diam diunduh sebagai direct link. Import Google Drive dan direct link tetap seperti sebelumnya; file yang sudah terlanjur terimport tidak disentuh.

## [0.2.28] - 2026-12-19

### Removed
- **Fitur AI dihapus tuntas** (keputusan user): service analisis AI audio (Gemini/OpenAI/DeepSeek/SumoPod/custom), endpoint `POST /audio/:id/analyze-ai`, `POST /profile/ai-settings` dan `POST /profile/test-ai`, kartu + modal AI Integration di halaman Profile, serta tes terkait dibuang. Saat boot, sisa pengaturan `ai_provider`/`ai_base_url`/`ai_api_key`/`ai_model` (termasuk API key tersimpan) dihapus dari database dan kolom `audio_tracks.ai_analysis` lama dibuang bila ada — data lama tidak membuat aplikasi crash. Deklarasi "Konten AI" untuk upload YouTube tetap ada karena itu metadata YouTube, bukan fitur AI panel.

### Fixed
- Video yang sedang dipakai stream playlist/muxing yang berjalan tidak bisa lagi dihapus di tengah live (guard kini memeriksa `playlist_items`, termasuk hapus massal isi folder; yang sedang live dilewati dan dilaporkan).
- Upload, pindah folder, edit, dan import URL dengan folder yang tidak ada atau salah tipe kini ditolak dengan pesan jelas (sebelumnya aset bisa hilang dari UI atau diam-diam jadi tanpa folder); upload audio kini menghormati folder tujuan.
- Upload massal file bernama sama tidak lagi saling menimpa: nama file video/audio/image diberi suffix unik yang direservasi atomik di disk.
- Folder bertipe bebas dan nama folder dobel (per tipe) ditolak; judul kosong/spasi jatuh ke nama file; hapus gambar melaporkan kegagalan dengan jujur dan daftar gambar menampilkan badge pemakaian grup thumbnail.
- Import audio/gambar yang folder tujuannya dihapus di tengah download tidak lagi meninggalkan file yatim: folder divalidasi ulang sesudah download dan file dibersihkan pada semua kegagalan sesudah download; kegagalan INSERT download video juga membersihkan file/job, ekstensi file sangat panjang dipotong, `folder_id` hanya menerima digit, hapus folder audio/gambar mengembalikan aset legacy salah tipe ke tanpa folder, dan hapus massal gambar tidak menghitung id dobel/basi sebagai gagal.
- Import audio/gambar dari URL kini berjalan sebagai job background dengan progress + tombol batal di modal, batas ukuran sama seperti upload langsung (audio 2 GB, gambar 50 MB; video 5 GB), timeout total dan timeout idle, sehingga request tidak lagi menggantung tanpa batas dan file kegedean ditolak di tengah jalan dengan file parsial dihapus. Import Mega/MediaFire memakai nama file + ekstensi aslinya (mis. `.flac`/`.png`, bukan lagi nama placeholder `.mp3`/`.jpg`), dan format di luar daftar yang diizinkan ditolak. Import video yang gagal/dibatalkan/terputus restart tidak lagi meninggalkan baris error yatim dan file parsial di library.
- Upload chunked: ukuran tiap chunk divalidasi persis (chunk terakhir sebesar sisa file). Sesi yang semua chunk-nya sudah terkirim tetapi finalize-nya gagal tidak lagi dibuang — banner resume menawarkan penyelesaian ulang tanpa upload ulang, chunk tetap tersimpan sampai baris video berhasil dibuat, dan file gabungan parsial dibersihkan.
- Perbaikan lanjutan import/upload: batal yang diklik sesudah download selesai (atau sebelum job terdaftar) kini benar-benar membatalkan dan tidak lagi dilaporkan selesai; import paralel berbagi satu reservasi ruang disk sehingga totalnya tidak melewati batas aman; chunk yang hilang dari sesi upload lengkap kini terdeteksi dan cukup diupload ulang chunk itu saja; nama file asli yang sangat panjang dipotong dengan ekstensi dipertahankan; file parsial audio/gambar dari import yang terputus restart dibersihkan saat boot; sumber yang diam sebelum data mengalir kena timeout idle, dan disk penuh (ENOSPC) tidak lagi memicu unduhan ulang Google Drive.
- Resume upload chunked yang memilih file yang sama kini benar-benar melanjutkan sesi lama dan hanya mengupload chunk yang belum terkirim (sebelumnya sesi resume terhapus sebelum submit sehingga semua chunk diupload ulang). Modal import URL tidak bisa ditutup selama import berjalan, tombol batal yang gagal terkirim bisa dicoba lagi, dan file yatim di root folder uploads (mis. restart di tengah rename hasil import) dibersihkan saat boot.
- Isi file aset kini divalidasi sungguhan (bukan cuma ekstensi): file palsu/salah label (mis. teks bernama `.mp4`, JPEG bernama `.mp4`, video bernama `.mp3`) ditolak atau ditandai error dan file-nya dihapus, ekstensi yang berbohong dibetulkan mengikuti codec/container aslinya. Probe video/audio/gambar + thumbnail berjalan async lewat antrean terbatas (maks 2 proses) sehingga upload massal tidak lagi membekukan panel; kalau antrean penuh aset tetap `unverified` (tidak masuk picker, tidak bisa dipakai stream) dan di-probe ulang otomatis dengan backoff, termasuk sesudah restart.
- Normalisasi loudness audio aman: analisis upload dibatasi 2 ffmpeg bersamaan, satu job per track (normalize/analyze dobel ditolak, track yang dipakai stream berjalan tidak bisa dinormalize), hasil normalize ditulis ke file temp `.m4a` jujur lalu divalidasi + diukur ulang sebelum ditukar (gagal = file asli utuh, rollback), metadata/cover dipertahankan. Aset `unverified`/`error` tidak lagi bisa dipilih untuk stream/playlist/thumbnail, dan track error tidak pernah naik status lewat antrean penuh/batal/skip/crash.

## [0.2.27] - 2026-12-19

- Perbaikan kritis+mayor stream/jadwal hasil QA 2026-12-18: pause/delete jadwal menghentikan live, race stop-start, overlay, retry, redaksi log, zombie jadwal, edit jadwal sungguhan, validasi jam/durasi, mode playlist per-stream.

### Fixed
- Mesin stream: restart cepat sesudah Stop tidak lagi dirusak proses ffmpeg lama (start menunggu proses lama benar-benar mati, exit lama tidak menulis sesi baru, termasuk muxing); timer perpindahan playlist tidak lagi menimpa start manual atau macet sesudah edit; audio overlay mode replace / video tanpa audio kini berhenti saat video selesai; ffmpeg gagal dijalankan tidak lagi macet berstatus running; start manual yang gagal tidak membatalkan retry yang menunggu; jatah retry pulih sesudah start manual dan sesudah sesi berjalan sehat 5 menit; shuffle menghormati loop playlist mati; stream key tidak bocor di log walau terpotong antar-chunk atau key lama sesudah rotasi; error file log tidak lagi menjatuhkan aplikasi.
- Mode playlist (Urut/Acak/Tanpa Loop) kini milik stream masing-masing, bukan mengubah playlist bersama yang dipakai stream lain; stream lama tetap mengikuti pengaturan playlistnya. Checkbox "Loop playlist" yang sebelumnya tidak berpengaruh saat membuat stream dan justru mengunci video pertama sesudah edit stream diganti pilihan mode yang sama di form buat/edit.
- RTMP URL yang berisi kredensial (`user:pass@host` atau `?token=...`) kini ditolak saat membuat/mengedit stream dan jadwal — stream key tetap di kolomnya sendiri — dan kredensial lama tidak lagi tampil di halaman panel maupun log stream.
- Playlist judul/thumbnail tidak bisa lagi dipasang sebagai sumber stream (dan sebaliknya) lewat kiriman form langsung; tipe playlist divalidasi di server saat buat/edit stream.
- Pause/Delete/Cancel jadwal yang sedang live kini benar-benar menghentikan stream (sebelumnya hanya baris jadwal yang berubah dan RTMP terus jalan tanpa batas). Jadwal pending yang jendelanya terlewat ditutup/dimajukan ke occurrence berikutnya, tidak lagi nyangkut zombie. Dua jadwal aktif tidak bisa lagi tumpang tindih pada stream atau stream key yang sama; duplikat jadwal dibuat dalam keadaan pause karena key-nya sama persis, dan resume/duplicate jadwal sekali jalan yang sudah lewat ditolak. TZ tidak valid tidak lagi menjatuhkan proses (fallback Asia/Jakarta), konversi jam menangani DST (gap digeser maju, jam ambigu mengambil occurrence pertama), dan jam kartu sekali jalan memakai zona aplikasi. Tombol Edit jadwal kini edit sungguhan (sebelumnya membuka modal baru kosong); pola cepat/subset playlist ditampilkan nonaktif "Belum Tersedia" karena belum diterapkan. Jam mulai kosong tidak lagi diam-diam jadi 06:00, jam stop kosong mode Tetap dan durasi 0/negatif/lebih dari 7 hari ditolak dengan pesan jelas.

## [0.2.26] - 2026-12-18

## [0.2.25] - 2026-12-17

### Fixed
- Font Inter panel kini benar-benar termuat: `@import` Google Fonts sebelumnya berada sesudah blok `:root` di bundle CSS sehingga tidak valid dan dibuang browser, panel selalu memakai font sistem. Import dipindah ke baris pertama bundle dan dijaga tes regresi di CI.

## [0.2.24] - 2026-12-16

### Fixed
- Stream playlist tidak lagi bangkit sendiri sesudah di-stop atau dihapus tepat saat satu video selesai dan video berikutnya belum mulai: timer perpindahan video kini dibatalkan saat stop dan status stream dicek ulang sebelum video berikutnya dijalankan.

## [0.2.23] - 2026-12-14

### Changed
- Sekeliling menu Aset/Koleksi disamakan dengan StreamHib: latar halaman #0F172A, sidebar #1E293B bertepi #4B5563 dengan item aktif #334155, toggle File Media aktif hijau #16A34A dan Koleksi/Playlist aktif indigo #4F46E5 di atas track #334155, tab playlist aktif mengikuti warna tabnya (Video indigo, Muxing pink #DB2777, Judul oranye, Thumbnail cyan) dengan tab nonaktif #334155, tombol Buat Muxing gradasi pink ke rose dan tombol buat lain mengikuti warna tabnya, input pencarian halaman #334155 bertepi #4B5563, kartu folder/aset/playlist #1E293B, tombol Upload mengikuti warna tipe file. Teks utama putih, sekunder #CBD5E1, redup #94A3B8.

## [0.2.22] - 2026-12-14

### Changed
- Warna muxing memakai tangga warna StreamHib persis: modal dan kartu hasil #1E293B bertepi #303A4B/#4B5563, panel kolom #222D40 dengan strip header #334155, input nama #334155 dan input cari/filter #1E293B, baris checklist transparan dengan keadaan terpilih #2B374B bertepi hijau tipis #286250, judul Video Loop hijau #4ADE80 dan Audio Track pink #F472B6, tombol utama pink #DB2777 dan Batal #334155. Kartu hasil memakai kotak inset #243143 bertepi #2C3849 dengan aksen label hijau/pink serta chip tanggal, ikon, Edit, dan Hapus #334155 teks putih. Bagian Urutan Video/Audio tetap polos transparan tanpa kotak dan tanpa ganti warna.

## [0.2.21] - 2026-12-14

### Changed
- Tampilan muxing memakai gaya A pilihan user (berkotak teal): permukaan modal #101a2e, panel kolom #16233c, baris terpilih #0d2f33 bertepi #14b8a6, pill jumlah dipilih #0e3a3a/#2dd4bf, bagian Urutan Video/Audio polos transparan tanpa kotak (nomor teks biasa, ikon abu), tombol utama gradasi #0d9488 ke #0891b2. Kartu hasil muxing memakai palet yang sama dengan kotak Video Loop/Audio Track inset, tombol Edit teal lembut dan Hapus merah lembut, tanpa ungu dan tanpa glow.

## [0.2.20] - 2026-12-14

### Changed
- Tampilan muxing dimodernkan rata tanpa kotak-dalam-kotak: modal dua kolom dipisah garis vertikal sangat tipis, panel Urutan tanpa kotak inset, baris checklist transparan dengan hover putih 4% dan terpilih teal 10%, permukaan modal gelap bersih border putih 8% radius 20, input putih 4% dengan ring fokus teal tipis, hitungan dipilih jadi pill teal lembut. Kartu hasil muxing rata border putih 8% radius 16, statistik Video Loop/Audio Track tanpa kotak inset (label kecil abu, angka besar putih), tombol Edit/Hapus ghost, hover border naik halus. Tanpa glow/neon.

## [0.2.19] - 2026-12-14

### Changed
- Poles kerapian dan warna muxing: Pilih Semua satu baris rata kiri sejajar checkbox item, baris checklist modal berkotak rapat dengan keadaan terpilih teal, tiap kolom modal jadi panel dan panel Urutan berkotak inset, kartu muxing header ikon+nama+chip tanggal sejajar kanan dengan angka file besar, tombol Edit aksen teal dan Hapus merah lembut, permukaan lebih terang berkontras tanpa glow.

## [0.2.18] - 2026-12-14

### Changed
- Modal muxing dua kolom Video Loop dan Audio Track: pencarian, filter folder (teks utuh), Pilih Semua, checklist baris horizontal rata kiri, dan panel Urutan Video/Audio di bawah tiap kolom dengan naik/turun/hapus. Satu aksen teal.
- Daftar hasil muxing jadi kartu grid responsif: ikon, nama satu baris, chip tanggal, kotak VIDEO LOOP dan AUDIO TRACK berisi jumlah file, tombol Edit/Hapus di bawah kartu. Tab playlist lain tetap list vertikal.

## [0.2.17] - 2026-12-14

### Changed
- Judul kartu aset Video/Audio/Images satu baris ellipsis (nama penuh di tooltip). Daftar playlist semua tab jadi list vertikal satu kolom full width, bukan grid.
- Kartu video/audio yang dipakai jadwal menampilkan badge "Dipakai di N jadwal" (atau "Dipakai stream aktif"); grup judul/thumbnail yang dipakai jadwal ber-badge DIGUNAKAN teal ringkas.
- Daftar jadwal jadi list ringkas sebagai tampilan bawaan: thumbnail kecil, judul satu baris, subjudul channel, playlist, dan mode, jam mulai mono di kanan, badge status, aksi ikon; jadwal jeda barisnya abu-abu.
- Baris grup judul menampilkan preview 2 judul pertama; baris grup thumbnail menampilkan thumbnail asli (maks 4).
- Modal muxing: kotak pencarian dan filter folder sendiri-sendiri di bagian video dan audio; filter hanya menyembunyikan baris, centang dan urutan terpilih tidak hilang.

## [0.2.16] - 2026-12-14

### Changed
- Modal detail video: tombol Download Thumbnail dan Set Thumbnail dari frame dihapus.
- Kartu audio diperbaiki: area atas 16/9 utuh, ikon musik di tengah, badge LUFS dan durasi tidak terpotong.
- Kartu playlist (muxing, video, judul, thumbnail) jadi persegi panjang lebar dengan meta satu baris dan aksi di kanan, efek glow/neon dihapus.

## [0.2.15] - 2026-12-14

### Changed
- Upload Video/Audio/Gambar jadi bulk: drag-drop + banyak file, daftar file dengan progress per file dan keseluruhan, gagal per file tidak menghentikan antrean. Tab From PC/From URL di modal upload video dihapus (import link tetap lewat tombol Import Drive).
- Kartu grid Video/Audio/Images seragam: thumbnail memenuhi area atas, badge status/LUFS kecil, judul maks 2 baris, meta satu baris, aksi ikon ringkas di bawah.
- Perbaikan bug CSRF: hidden field yang terselip di atribut action form dipindah ke dalam form (hapus video/audio, stop/start stream, jadwal, riwayat, playlist, judul/thumbnail, YouTube).
- Modal Buat/Edit Playlist Video, Playlist Judul, dan Playlist Thumbnail disamakan gaya modal muxing: lebar ringkas, header judul + keterangan satu kalimat, satu aksen teal, label normal, kotak info besar jadi teks kecil. Keterangan modal muxing diperjelas. Teks bawah logo sidebar menjadi "Live streaming 24/7" (label zona tetap di jam topbar).

## [0.2.14] - 2026-12-14

### Changed
- Modal Buat/Edit Playlist Muxing dirombak jadi daftar baris sederhana: tanpa kotak kosong, badge hitungan dobel, bagian terpilih terpisah, filter folder, dan tombol pilih-semua; urutan tampil sebagai nomor di baris terpilih dengan naik/turun di baris yang sama, cari hanya muncul bila daftar lebih dari 8. Bila library video atau audio kosong, modal ringkas berisi pesan yang kurang dan tombol Upload ke tab terkait.

### Security
- Audit OWASP Top 10 2021 (`docs/security-audit-owasp.md`): CSRF token per sesi untuk semua form/fetch/upload, enkripsi AES-256-GCM secret di DB (stream key, token YouTube, API key AI; migrasi otomatis, kunci dari `ENCRYPTION_KEY`/`SESSION_SECRET`), security header global (CSP, anti-clickjacking, nosniff, HSTS saat HTTPS), compose bind `127.0.0.1` default (`BIND=0.0.0.0` untuk LAN), log akses tanpa query string, audit log aksi admin, perbaikan stored XSS halaman Audio, ffmpeg/ffprobe `-protocol_whitelist file`, ownership playlist ditegakkan di streams/schedules, open redirect ditutup, preset YouTube/Twitch `rtmps://`.

## [0.2.13] - 2026-12-14
### Changed
- Tombol logout di topbar kanan atas (dobel dengan menu user di sidebar) diganti lonceng notifikasi: stream sedang live, jadwal terdekat, dan riwayat stream selesai/gagal terakhir, dengan badge hanya untuk kegagalan 24 jam terakhir.

### Changed
- Modal Buat/Edit Playlist Muxing: pilihan Mode Urutan Audio dihapus (pengaturan urutan di menu Live; playlist baru default loop urut, edit mempertahankan nilai lama), nama playlist full width, kolom Pilih Video/Audio tanpa kartu bertumpuk, filter status dibuang, area terpilih ringkas tanpa kotak kosong kedua.

## [0.2.12] - 2026-12-14
### Changed
- Sisa warna pink/indigo di pola cepat dan badge pill playlist disamakan teal.

## [0.2.11] - 2026-12-14

### Changed
- Menu Aset dirapikan satu aksen teal-cyan: tab Video/Audio/Images dan badge seragam, urutan toolbar sama di semua tab (Import Drive, Folder Baru, Upload, grid/list), empty state ringkas, tombol "Hapus terpilih" yang tidak berfungsi dihapus. Modal Playlist Muxing dan Buat Playlist dibersihkan dari warna pink/ungu/biru, checkbox playlist sebaris rata kiri, bahasa modal konsisten Indonesia.

## [0.2.10] - 2026-12-14
### Changed
- Node.js 20 (EOL April 2026) -> Node 24 LTS di image Docker dan CI.

## [0.2.9] - 2026-12-14

### Changed
- **Port bawaan 8080** di seluruh app/Docker/compose/docs (sebelumnya 7575, hanya mapping Docker yang 8080). Satu variabel PORT menggerakkan port host dan container.
- **.env minimal**: wajib hanya SESSION_SECRET; TZ_LABEL dihapus (label zona diturunkan dari TZ), NODE_ENV tidak lagi diminta ke user.
- CI: Trivy scan (vuln/secret/misconfig, HIGH/CRITICAL) menjadi gate sebelum build image.

## [0.2.8] - 2026-12-14

### Removed
- **Audio Mastering dihapus bersih** (tidak kepakai): view/service/route/fungsi AI/tombol dibuang, CDN wavesurfer ikut hilang.

### Changed - Beranda papan kendali
- Struktur baru: baris status live/jadwal terdekat, strip ringkasan satu baris, chart jam tayang 14 hari (SVG server-render tanpa library), panel server ringkas (CPU/RAM/disk/network, bandwidth hanya bila ada data), stream terakhir daftar ringkas. Logo dan menu aktif sidebar disamakan aksen teal-cyan.

## [0.2.7] - 2026-12-14

### Removed
- **Video Clipper dihapus** (tidak cocok di webapp ini, nanti app terpisah): route/view/tombol/fungsi AI highlight dibuang.

### Changed - Perapian tampilan
- Halaman aset (Video/Audio/Images/Playlist): satu aksen teal-cyan, Upload tombol utama, Import Drive/Folder Baru sekunder polos, empty state ringkas dengan tombol aksi, dropdown sort jelas, pill angka samar, trash massal berlabel.
- Beranda: statistik 8 kartu warna-warni dipangkas jadi 4 (Sesi Live, Terjadwal, Video, Playlist), Akses Cepat satu baris tombol, disk satu bar + satu baris teks.

## [0.2.6] - 2026-12-14

### Fixed
- Video dengan GOP lebih panjang dari durasi klip (tidak ada keyframe kedua) kini ditandai BELUM READY dengan alasan keyframe, bukan lolos cek GOP diam-diam (temuan QA v0.2.5).

## [0.2.5] - 2026-12-14

### Removed
- **Prepare (encode ulang) dihapus** atas keputusan pemilik: panel cukup mengecek kesiapan video (probe codec/GOP/bitrate + badge alasan), tanpa transcode. Video H.264+AAC+GOP <=2,5 detik otomatis ready; yang tidak lolos ditandai BELUM READY dengan alasan dan arahan konversi di luar panel. transcoder.js menjadi videoProbe.js.

### Fixed
- Badge kesiapan kini ikut menilai codec (kolom video_codec/audio_codec baru), bukan hanya GOP/bitrate; baris lama tanpa data codec tidak lagi diklaim ready. Import URL kini auto-ready bila compliant.

## [0.2.4] - 2026-12-14

### Removed
- **Fitur Loop Video dan Cut Audio dihapus** (permintaan pemilik, sudah ada app khusus): route/service/view/menu dibuang, +-5.100 baris. Hasil loop/cut lama tetap tampil sebagai video/audio biasa.

### Fixed - Performa panel
- Alert/dialog kini **lokal** (`public/js/alert.js`, kompatibel Swal.fire) menggantikan SweetAlert2 CDN yang memblokir render tiap halaman.
- CSS kini **satu bundle** digabung server saat boot (gzip +-40 KB, satu request) menggantikan @import 7 modul berurutan; link CSS memakai versi rilis (bukan timestamp) sehingga ter-cache immutable setahun — pindah menu tidak lagi mengunduh ulang CSS. JS per halaman juga berversi + cache 7 hari immutable, preconnect CDN SweetAlert.

## [0.2.3] - 2026-12-14

### Fixed - QA ulang v0.2.2 + uji upload
- **Tombol Prepare kembali ada** di kartu dan tabel Videos (dialog Prepare yatim tanpa pemicu sejak UI modular; video status uploaded tidak bisa jadi ready sehingga playlist terblokir). Video ready mendapat Re-Prepare.
- **CSS modul di-cache-bust** (`@import ...?v=0.2.3`): perbaikan overflow v0.2.2 tidak termuat browser pengguna lama karena modul CSS ter-cache terpisah dari app.css. Naikkan ?v= tiap rilis.
- Ukuran file kecil tampil KB (bukan 0.00 MB) di Images/Audio; kartu audio menampilkan durasi.
- Terverifikasi QA: upload video/audio/image sungguhan berhasil, menu Auto Upload hilang, dialog error gelap, tab Template bertahan.

## [0.2.2] - 2026-12-14

### Fixed - Hasil QA panel v0.2.1
- Menu sidebar "Auto Upload" placeholder (mengarah ke /videos, halaman belum ada) dihapus.
- Overflow horizontal di lebar 1024px: toolbar Live/Schedules wrap, tabel Users tidak keluar layar, grid Profile menyesuaikan; footer dialog Upload selalu terlihat di viewport pendek (body modal yang scroll).
- Dialog SweetAlert latar gelap solid + teks kontras (sebelumnya nyaris transparan).
- Tab Template YouTube bertahan sesudah simpan/hapus dan form-nya auto-scroll; teks zona waktu sidebar dipersingkat (mis. "WIB - Jakarta"); label folder/loop disamakan Bahasa Indonesia.
- Catatan: field API key AI sudah type=password sejak perbaikan keamanan v0.2.0 (temuan QA terkonfirmasi tertutup).

## [0.2.1] - 2026-12-13

### Fixed
- **Versi webapp di panel** - sidebar kini menampilkan versi rilis + commit pendek (mis. `v0.2.1 - abc1234`); sebelumnya CI menimpa versi dengan SHA sehingga tampil `v03ce56c`. CI membakar `APP_VERSION` dari tag semver dan `APP_COMMIT` dari SHA; build main menampilkan versi package.json.
- Catatan GitHub Release berhenti di heading changelog berikutnya format apa pun.
- **Jam panel deteksi zona waktu otomatis** - jam topbar berlabel WIB/WITA/WIT mengikuti zona waktu browser pengguna (Asia/Jakarta/Pontianak, Asia/Makassar, Asia/Jayapura; di luar itu nama zona/offset UTC), sidebar menampilkan zona terdeteksi menggantikan tulisan permanen "Timezone Server: WIB".

## [0.2.0] - 2026-12-13

Rilis bertag pertama. Isinya seluruh pekerjaan sampai hari ini: audio studio
(cut/mastering/normalize + analisis AI), video clipper, images, modular UI,
hardening batch 1-4, perbaikan keamanan kritis, dan perbaikan CI Docker.

### Fixed - Keamanan audit kode baru (sebelum rilis)
- **AI service tidak bisa lagi dipakai SSRF / membocorkan API key** - `ai_base_url` wajib https + host publik (divalidasi saat simpan, test, dan sebelum tiap request; agent DNS anti-rebinding, redirect dimatikan). API key tidak lagi dirender ke halaman Profile, key Gemini dikirim via header `x-goog-api-key` (bukan query string), dan error axios diredaksi sebelum masuk log/client. Konsekuensi: provider AI custom via `http://`/LAN/localhost sekarang ditolak.
- **Stored XSS ditutup di banyak titik** - MIME gambar/thumbnail ditentukan dari allowlist ekstensi, bukan mimetype kiriman client (file `.png` berisi HTML tersaji sebagai `image/png` + nosniff; ekstensi tak dikenal dipaksa download + CSP sandbox). Judul/nama/metadata ffprobe/output AI di-escape sebelum masuk `innerHTML`/dialog/atribut; pola `onclick` berisi nama channel diganti data-attribute + listener.
- **Satu guard SSRF yang benar-benar jalan** - `src/ssrfProtection.js` (dead code, hanya dipakai test) dihapus, tesnya diarahkan ke `urlGuard`; `urlGuard` kini juga memblokir CGNAT `100.64.0.0/10` dan `*.arpa`.
- **Target stream hanya `rtmp://`/`rtmps://`** - path lokal/`tcp://`/`http://` ditolak di route dan sebelum ffmpeg spawn, jadi ffmpeg tidak bisa diarahkan menulis file lokal.
- **OAuth YouTube memakai `state`** acak sekali pakai (anti account-linking CSRF).
- **Upload besar dicek disk dulu** (clipper, audio mastering, images, thumbnail), cut audio tidak lagi `spawnSync` yang membekukan server (async + timeout + stderr dibatasi), normalisasi massal maks 2 ffmpeg bersamaan, dan eskalasi SIGKILL proses macet diperbaiki.
- **Ownership playlist ditegakkan** di endpoint title/thumbnail/export/file.
- **`SESSION_SECRET` wajib di production** - image/compose menyetel `NODE_ENV=production` dan app menolak jalan dengan secret kosong/default.


### Fixed — CI Docker macet di arm64 (QEMU illegal instruction)
- **Build image sekarang native per arsitektur** — amd64 di `ubuntu-latest`, arm64 di `ubuntu-24.04-arm`, push by digest lalu digabung jadi satu manifest multi-arch. Sebelumnya arm64 diemulasi QEMU: binary Node arm64 crash `qemu: uncaught target signal 4 (Illegal instruction)` saat `npm ci`, build menggantung sampai di-cancel (run 49133216816; amd64 sendiri selesai ~30 detik).
- **Dockerfile lebih ramping** — toolchain compile (python3/make/g++) dibuang karena better-sqlite3 punya prebuild musl amd64+arm64; cache mount untuk npm/apk; `COPY --chown` menggantikan `chown -R /app`. Provenance/SBOM attestation dimatikan, cache GHA dipisah per platform.

### Fixed — Keamanan (temuan kritis)
- **`/api/events` (SSE statistik server) sekarang wajib login sungguhan** — sebelumnya cukup cookie berisi string `connect.sid`, siapa pun bisa membaca CPU/RAM/disk/bandwidth server.
- **Path traversal chunked upload ditutup** — `uploadId` divalidasi format hex 32 karakter sebelum menyentuh filesystem; id rekayasa tidak lagi bisa membaca/menghapus file di luar folder chunk. `tailLog` loop juga hanya menerima jobId numerik.
- **Sesi user yang dihapus / password-nya diganti langsung mati** — kolom baru `users.session_version`; ganti/reset password menaikkan versi dan mencabut sesi lain user tersebut. Login/setup juga me-regenerate session id (anti fixation).
- **Rate limit login tidak bisa di-bypass header palsu** — IP klien diambil dari `req.ip` saja; `trust proxy` default sekarang `loopback` (proxy di host yang sama), bisa diatur via env `TRUST_PROXY`. Ditambah bucket per-username (10 kegagalan/15 menit).
- **Import URL anti-SSRF + anti disk-penuh** — modul baru `src/urlGuard.js`: hanya http/https, host privat/loopback/link-local ditolak, setiap redirect divalidasi ulang, DNS lookup socket memvalidasi alamat yang benar-benar dikoneksikan (anti DNS rebinding). Deteksi sumber dari hostname, bukan substring URL. Download dibatasi sisa disk aman selama streaming, hasil wajib terbukti video valid (ffprobe) sebelum masuk library, ekstensi dipaksa format video, URL invalid dilaporkan ke user alih-alih menjatuhkan proses.
- Tes regresi baru `scripts/test-security.js`, dijalankan di CI.

### Fixed — Production fix batch 3.1 (Scheduler hardening)
- **Perlindungan 2-Lapis Missed One-Time Schedule** — Layer A pada `reconcileOnBoot` otomatis menandai jadwal one-time yang seluruh jendela eksekusinya telah lewat (`stop_at <= nowIso`) menjadi `done` ('missed scheduled window during server downtime'). Layer B pada query `toStart` di `tick()` menambahkan filter `AND (s.stop_at IS NULL OR s.stop_at > ?)` sehingga jadwal yang telah kedaluwarsa tidak akan pernah di-start atau memicu broadcast singkat 15 detik saat boot.
- **Pemulihan Status Transien Saat Boot (`stopping` & `finishing`)** — `reconcileOnBoot` kini mencakup status transien `IN ('started', 'stopping', 'finishing')` sehingga crash yang terjadi di tengah penutupan jadwal dapat dipulihkan secara aman (jadwal one-time menjadi `error`, jadwal recurring di-reschedule ke hari berikutnya).
- **Kebijakan Retensi Error Recurring Schedule (30 Menit)** — untuk recurring schedule tanpa `stop_at` (manual stop mode), status error dipertahankan minimal 30 menit setelah `start_at` sebelum otomatis di-reschedule ke hari berikutnya, mencegah terhapusnya pesan `last_error` secara prematur pada tick berikutnya.
- **Eksplisit `schedule_type = 'once'` pada Edit Stream** — penyisipan/pembaruan jadwal dari modal edit stream (`src/routes/streams.js`) kini secara eksplisit menetapkan `schedule_type = 'once'`.
- **Kalkulasi Kalender untuk Overnight Stream** — `src/scheduler/occurrence.js` menghitung waktu stop siaran malam hari menembus tengah malam berbasis tanggal hari esok kalender lokal (`addDaysToYMD(candidateYmd, 1)`).
- **Test suite baru: `scripts/test-batch3-1.js`** — 12 skenario pengujian komprehensif (38 checks) untuk seluruh kasus hardening. Hasil: 38 passed, 0 failed.

### Added — Production fix batch 3 (Recurring scheduler implementation)
- **Modul kalkulasi occurrence baru (`src/scheduler/occurrence.js`)** — mendukung mode perulangan harian (`daily`) dan hari tertentu (`days` dengan bitmask/array `repeat_days` 0–6: 0=Minggu, 1=Senin..6=Sabtu) secara deterministik dan timezone-aware.
- **Kalkulasi Next Occurrence & Overnight Support** — menangani transisi hari, perubahan bulan, pergantian tahun, dan durasi siaran yang melewati tengah malam (misal 23:30 s/d 01:30 keesokan harinya) tanpa pergeseran offset tanggal.
- **Kebijakan Date Range (`date_range_start` & `date_range_end`)** — batas rentang tanggal bersifat inklusif: dimulai tepat pukul 00:00:00 waktu lokal pada tanggal mulai, dan berakhir pukul 23:59:59 waktu lokal pada tanggal akhir. Jadwal di luar rentang otomatis ditandai `done`.
- **Kebijakan Missed Occurrence** — jika server offline atau tertunda saat jadwal jatuh tempo, occurrence masa lalu **tidak pernah dieksekusi terlambat** (mencegah siaran live liar yang tidak sengaja). Sistem otomatis memajukan status ke occurrence masa depan berikutnya.
- **Proteksi Duplicate Execution (Atomic Claim)** — klaim eksekusi jadwal berbasis query atomik SQLite (`UPDATE schedules SET status = 'started' WHERE id = ? AND status = 'pending'`), mencegah double execution dari multi-tick scheduler maupun persaingan callback bersamaan. Guard `justStartedIds` mencegah transisi premature di tick yang sama.
- **Restart Recovery & Rescheduling** — saat boot (`reconcileOnBoot`), jadwal one-time yang terhenti ditandai `error`, sedangkan jadwal recurring yang aktif atau terhenti otomatis dikembalikan ke `pending` dan dimajukan ke occurrence berikutnya. Saat stream selesai (`handleScheduleCompletion`), jadwal recurring otomatis di-reschedule ke hari berikutnya.
- **Kompatibilitas Penuh One-Time Schedules** — jadwal `once` tetap mempertahankan alur satu kali jalan (`pending` → `started` → `done`), dan pembuatan schedule dari baris stream selalu eksplisit `schedule_type = 'once'`.
- **Test suite baru: `scripts/test-batch3.js`** — 18 skenario pengujian (42 checks total) mencakup seluruh skenario harian, pemilihan hari, date range (pre/active/post/boundary), overnight, pergantian bulan/tahun, atomic claim, concurrency race condition, missed occurrence skip, dan graceful shutdown idempotency. Hasil: 42 passed, 0 failed.

### Added — Production fix batch 2 (FFmpeg graceful shutdown & child process lifecycle)
- **Shared child process termination utility (`src/processUtils.js`)** — menyediakan fungsi `isProcessAlive(proc)` dan `terminateProcess(proc, { sigtermTimeout, sigkillTimeout })` untuk terminasi bertahap (SIGTERM → tunggu hingga 2s → eskalasi SIGKILL → tunggu hingga 1s) yang tidak pernah menggantung event loop aplikasi.
- **Graceful shutdown pada `streamManager`** — menghentikan health check interval, membatalkan timer retry, memperbarui status DB stream ke `idle` serta history `completed` ('Server shutdown'), menghentikan main FFmpeg dan audio process (muxing), membersihkan file concat sementara, dan menolak job baru saat shutdown.
- **Graceful shutdown pada `transcoder`** — melacak child process aktif, mengirim SIGTERM/SIGKILL, menghapus file transcode `.mp4` parsial yang belum selesai, memperbarui status video ke `error` ('transcoding cancelled: server shutdown'), dan menolak start job baru saat shutdown.
- **Graceful shutdown pada `looper`** — menghentikan FFmpeg phase 1 / phase 2, menghapus file unit seamless `.loop_seamless_*.mp4` dan output video parsial, memperbarui status DB ke `error`, dan menolak request loop baru saat shutdown.
- **Graceful shutdown pada `audioManager` & audio services** — menghentikan analisis loudness / normalisasi pass 1 & pass 2, membersihkan file temporary `.norm-tmp.m4a`, menghentikan background silence detection pada `audioCutService`, dan membersihkan file mastering parsial pada `audioMasteringService`.
- **Active process tracking & shutdown pada `clipper` (`src/routes/clipper.js`)** — melacak semua proses FFmpeg clipper dalam `Set`, membatalkan seluruh proses saat shutdown, dan menolak pembuatan klip baru saat shutdown.
- **Server lifecycle integration di `app.js` (`SIGTERM` & `SIGINT`)** — menghentikan timer scheduler (`scheduler.stop()`), menutup penerimaan koneksi HTTP baru (`server.close()`), mengeksekusi shutdown paralel seluruh service dengan `Promise.allSettled`, menutup database SQLite (`db.close()`), dilengkapi force-exit timer 10 detik sebagai proteksi kegagalan.
- **Test suite baru: `scripts/test-batch2.js`** — 47 pengujian mencakup verifikasi sinyal SIGTERM, eskalasi SIGKILL pada proses keras kepala, terminasi proses yang sudah mati tanpa error, pembersihan file sementara, isolasi error via `Promise.allSettled`, penolakan job baru, serta verifikasi penghapusan proses yatim (zero orphan check via OS PID `process.kill(pid, 0)`).

### Fixed — Production fix batch 1 (stream key leakage & scheduler form)
- **Halaman Live (`/streams`) tidak lagi merender stream key asli** — key di kartu Live aktif (teks, `title`, `data-key`) kini ter-mask (`••••••••` + 4 karakter terakhir); pencarian kartu memakai nilai ter-mask.
- **"Muat Dari Stream Tersimpan" tidak lagi menaruh key asli di atribut `data-key`** — form mengirim `reuse_stream_id` dan backend menyalin key tersimpan saat field key dikosongkan.
- **Route Streams/Dashboard/Schedules tidak lagi meneruskan `stream_key` mentah ke view** (helper baru `src/streamKeyMask.js`); payload SSE `/api/events` dikunci dengan allowlist field (hanya metrik sistem).
- **Form "Jadwalkan Live Baru" tidak lagi mengirim field ganda** (`channel_name`, `category`, `title_playlist_id`, `thumbnail_playlist_id`) — bagian YouTube-event memakai `youtube_channel_name`, `youtube_category`, `rotation_title_playlist_id`, `rotation_thumbnail_playlist_id`. Semua kontrol UI tetap ada.
- **`POST /schedules` menormalisasi input (array/objek → scalar, ID → integer/null)** dan membuat stream + schedule + update playlist dalam satu transaksi DB (tidak ada lagi baris `streams` yatim saat validasi/insert gagal). `POST /schedules/:id/duplicate` juga atomik.
- Test baru: `node scripts/test-batch1.js` (memakai database temp, tidak menyentuh data production).

### Fixed — vnStat in Docker support
- **Menambahkan paket `vnstat` ke dalam Dockerfile** dan memetakan database `vnstat` dari host VPS (`/var/lib/vnstat`) ke dalam container secara read-only agar statistik bandwidth bulanan dapat dibaca saat dijalankan via Docker.

### Changed — Loop tool UX
- **Form Loop dirapikan jadi builder dua kolom** — pilihan video, durasi, title, mode, audio overlay, dan preview sumber sekarang lebih mudah discan.
- **Loop form sekarang menampilkan thumbnail video sumber** dan estimasi loop secara ringkas.
- **Validasi Loop form pindah ke inline error** — tidak lagi memakai popup `alert()`.

### Changed — Dashboard bandwidth label
- **Kartu Bandwidth di Dashboard disederhanakan** — subteks sekarang hanya "Total bulan ini", tanpa detail In/Out.
- **Kartu Memory di Dashboard sekarang menampilkan used / total** — unit adaptif dari MB ke GB.

### Changed — Stream creation modal
- **Schedule dipindah ke modal New Stream** — create stream sekarang punya tab Stream / Schedule / Audio, dan bisa langsung membuat jadwal saat stream dibuat.
- **Tombol kalender per-row di halaman Streams dihapus** supaya alur utama tidak bercabang dan lebih mudah dipahami.
- **Modal New Single Stream sekarang menampilkan preview thumbnail video** — video picker dipindah ke bawah field Name, area kanan dipakai untuk visual video yang akan live.
- **Modal create/edit stream diperlebar** supaya form dan preview video terasa lebih lega.

### Fixed — Stream key secret handling
- **Edit stream modal tidak lagi render stream key lama ke HTML** — `data-stream-key` di tombol Edit dihapus dari Single Stream dan Playlist Stream.
- **Edit stream key sekarang opsional** — field key dikosongkan saat modal dibuka; kalau dibiarkan kosong, backend mempertahankan key lama. Isi field hanya kalau ingin mengganti key.

### Added — Schedule from stream rows
- **Tombol kalender di Single Stream dan Playlist Stream** — buat jadwal start/stop langsung dari row stream tanpa perlu klik Start manual.
- **Badge pending schedule di row stream** — menampilkan jadwal pending terdekat dengan `formatTimeShort()`.
- **Route baru `POST /streams/:id/schedule`** — memakai parser timezone yang sama dengan halaman `/schedules`.
- **Sidebar disederhanakan** — item Schedules dihapus karena scheduling sekarang dibuat langsung dari halaman Streaming.

### Fixed — Modal layout
- **Form modal tidak melebar mengikuti isi input/select panjang** — grid form sekarang memakai kolom yang bisa shrink, field dibatasi ke lebar parent, dan modal body memakai vertical scroll tanpa horizontal overflow.
- **Footer modal tidak memotong tombol action** — footer tidak ikut shrink dan tombol punya tinggi minimum stabil.
- **Form di dalam modal sekarang ikut layout flex** — memperbaiki kasus `modal-body` mendorong footer keluar pada modal New/Edit Stream.

### Added — Dashboard bandwidth via vnStat
- **Kartu Uptime diganti menjadi BW Bulan Ini** — menampilkan total bandwidth bulan berjalan dengan breakdown `In` dan `Out`.
- **Module baru `src/bandwidthManager.js`** — membaca `vnstat --json`, cache 60 detik, fallback aman ke `N/A` kalau vnStat belum terpasang/aktif.
- **Payload `/api/system` dan `/api/events`** sekarang menyertakan `bandwidth` supaya kartu dashboard ikut refresh.

### Added — YouTube Upload: Restart-aware retry
- **`reconcileOnBoot()` di `youtubeUploader.js`** — message lebih actionable: "Upload interrupted by server restart. Click Retry to upload again." (dari sebelumnya generic "upload interrupted").
- **Retry button (orange refresh icon) di video library** — muncul kalau ada upload yang ke-interrupt server restart. Klik buka modal upload lagi (start dari awal — true resume tidak di-support karena googleapis tidak expose resumable upload URL).
- **Disclaimer di upload modal** — warn user bahwa kalau server restart mid-upload, harus mulai ulang. Tujuan: set expectation untuk file besar (10+ GB) yang butuh waktu lama.
- Annotation `youtube_interrupted` flag di video library row (dari `last_error` regex match).

### Added — Audio Loudness Normalization
- **EBU R128 / ITU BS.1770 normalization** ke -14 LUFS (YouTube standard) — bikin volume audio konsisten antar video, viewer tidak perlu adjust volume saat ganti video di playlist.
- **Phase 1 — Audio Library** — semua audio yang di-upload otomatis di-normalize via 2-pass `loudnorm` filter (analyze → apply). File overwrite di disk. Loudness measurements (integrated LUFS, true peak, LRA) disimpan di kolom baru `audio_tracks.{integrated_lufs, true_peak_db, loudness_range, normalized}`. UI di `/audio` tampilkan kolom **Loudness** dengan badge ✓ -14 LUFS dan source loudness di tooltip.
- **Phase 2 — Loop output** — `loudnorm=I=-14:TP=-1.5:LRA=11` di-chain ke audio filter di phase 2 (smooth) atau single pass (fast), apply setelah `amix`. Output video Loop guaranteed -14 LUFS regardless of source levels (video crackling + audio overlay). Solve real problem: kalau audio overlay di-attenuate ke 0.3 dan video source quiet, output sebelumnya bisa jadi -22 LUFS (terlalu pelan). Sekarang konsisten.
- **Module API baru** di `audioManager.js`: `normalize(path)`, `analyzeLoudness(path)`, `applyLoudnessNormalization(path, measured)`, `LOUDNESS_TARGET`.
- **Soft fail** — kalau normalize gagal saat upload, file tetap bisa dipakai (`normalized=0`), error logged ke `last_error`.
- **Codec preservation** saat normalize: MP3 → libmp3lame, M4A/AAC → aac, OGG/Opus → libopus, WAV/FLAC → flac, lainnya → aac fallback.

### Added — YouTube Integration (Phase 2: Upload)
- **Tombol "Upload to YouTube"** di video library — muncul untuk video status `ready`. Dropdown privacy: Unlisted (default, rekomendasi), Private, atau Public. Default category: Music (10).
- **Resumable upload** via `googleapis` library — handle chunked upload + auto-retry transparently. Progress real-time via polling (2 detik). Bytes sent + percent + status di UI.
- **Cancel upload** mid-progress — abort signal ke googleapis. Cleanup DB row + log "cancelled".
- **Status indicators** di video library:
  - **Belum upload** → tombol YouTube putih (klik buka modal)
  - **Uploading** → icon YouTube biru dengan badge percent (e.g. "47%"), auto-refresh 3s
  - **Done** → icon YouTube hijau (klik buka YouTube Studio untuk edit metadata + publish)
  - **Belum connect** → icon abu-abu, klik redirect ke `/youtube`
- **Tabel baru `youtube_uploads`** — track semua upload jobs. Fields: video_id, youtube_video_id, title, privacy, category_id, status, bytes_sent, total_bytes, percent, last_error, started_at, finished_at. Status state machine: `pending → uploading → done | error | cancelled`.
- **Module `src/youtubeUploader.js`** — pattern mirip `transcoder.js`/`looper.js`: in-memory `jobs` Map + DB persistence + `reconcileOnBoot()` reset stale uploads.
- **Routes baru:** `POST /youtube/upload/:videoId` (start), `GET /youtube/upload/:jobId/progress` (polling), `POST /youtube/upload/:jobId/cancel`, `GET /youtube/uploads/active` (list active jobs).
- **Log per upload:** `logs/youtube-upload-<uploadId>.log` — capture full lifecycle + error response details dari Google API.
- **Default behavior:** privacy=unlisted, notifySubscribers=false, selfDeclaredMadeForKids=false, no description/tags (user edit manual di Studio setelah upload).
- **Auto-detect duplicate jobs** — kalau video sama lagi uploading, throw error supaya tidak upload 2x.

### Added — YouTube Integration (Phase 1: Auth)
- **OAuth2 connection ke YouTube** — halaman baru `/youtube` untuk hubungkan akun YouTube ke AwanStream. Single-account model. Token refresh otomatis (googleapis library handle transparently). Disconnect tombol revoke token di Google + clear DB.
- **Tabel baru `youtube_accounts`** — store access_token, refresh_token, channel_id, channel_title, expiry_date.
- **Module `src/youtubeManager.js`** — API: `isConfigured()`, `getAuthUrl()`, `exchangeCodeAndStore()`, `getAuthedClient()`, `getStatus()`, `disconnect()`. Auto-persist refreshed tokens via `oauth2.on('tokens')`.
- **Routes** — `GET /youtube` (status page), `GET /youtube/connect` (redirect to consent), `GET /youtube/callback` (OAuth callback handler), `POST /youtube/disconnect`.
- **Setup guide** di `docs/youtube-setup.md` — step-by-step Google Cloud Console + OAuth consent screen + redirect URI configuration.
- **Sidebar nav** — "YouTube" item baru dengan icon YouTube logo.
- **Env vars baru (opsional):** `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI`.
- **Phase 2 (planned):** tombol "Upload to YouTube" di video library, resumable upload dengan progress, default privacy=private (user publish manual via YouTube Studio).
- **Dependency baru:** `googleapis ^171.4.0`.

### Added — Download buttons & Security hardening
- **Tombol Download di Library** — video library dan audio library sekarang punya tombol download per row. File dikirim dengan filename yang friendly (dari title, sanitized ASCII-only untuk RFC 6266 compliance). Express `res.download()` handle HTTP Range requests otomatis, jadi file besar (10+ GB) bisa resume kalau pakai download manager seperti IDM/FDM.
- **Thumbnail tools untuk YouTube** — di video preview modal ada 2 tombol baru:
  - **📸 Set thumbnail from current frame** — scrub ke frame yang bagus, klik tombol, AJAX capture frame itu sebagai thumbnail video (update in-place tanpa reload). Berguna untuk pilih frame paling dramatis buat thumbnail YouTube (misal: api lagi besar di video fireplace).
  - **⬇ Download thumbnail** — download JPEG 1280×720 dengan filename dari title. Cocok sebagai base image untuk di-edit di Canva/Photoshop (tambah text, logo, dll).
  - Backend: `generateThumbnail(path, id, { atSecond })` extended, `POST /videos/:id/regen-thumb` terima body `at_second`, route baru `GET /videos/:id/thumb/download`.
- **Security fix: protected media serving** — sebelumnya `app.use(express.static('public'))` meng-expose folder `public/uploads/` tanpa auth, siapapun dengan URL bisa akses video/audio/thumbnail. Sekarang static middleware hanya serve `/css/` (assets browser yang memang public). Media files diakses via route protected:
  - `GET /videos/:id/file` — stream video (untuk HTML5 `<video>` preview, support HTTP Range)
  - `GET /videos/:id/download` — download dengan filename friendly
  - `GET /videos/:id/thumb` — thumbnail image (cacheable)
  - `GET /audio/:id/download` — download audio dengan filename friendly
- Semua view yang sebelumnya pakai `/uploads/thumbs/<file>` atau `/uploads/<file>` diubah ke URL-based route. Query playlists juga ikut include `video_id` di collage thumbnails.

### Added — Loop + Audio Overlay
- **Audio overlay di Loop tool** — saat bikin video loop panjang, user bisa attach audio track dari Audio Library sebagai musik background. Audio otomatis di-loop mengikuti target durasi. Dua mode: **Mix** (gabung dengan suara asli video, default volume 0.3) atau **Replace** (ganti total suara video dengan audio overlay). Cocok untuk use case fireplace pendek + jazz background → video panjang siap upload ke YouTube. FFmpeg `amix` filter di phase 2 (smooth) atau single-pass (fast). Video tetap `-c:v copy` (no re-encode video), hanya audio yang di-encode ke AAC 192k.

### Added — Audio Library (separate from videos)
- **Tabel baru `audio_tracks`** — storage terpisah untuk file audio (MP3, M4A, AAC, WAV, OGG, OPUS, FLAC, WMA). Kolom: `id, title, filename, size_bytes, duration_seconds, codec, bitrate, sample_rate, channels, status, last_error, created_at`. File audio disimpan di `public/uploads/audio/`, terpisah dari video di `public/uploads/`.
- **Halaman `/audio`** — Audio Library di sidebar (Videos → Audio). Upload via XHR dengan progress bar (max 500 MB per file), rename, delete. Menampilkan codec, duration, bitrate, channels (mono/stereo), size, status.
- **Module `src/audioManager.js`** — API: `register()`, `getFilePath()`, `remove()`, `list()`, `listReady()`, `probe()`. Probe ffprobe saat upload, cache metadata. Delete guard: tidak bisa hapus track yang sedang dipakai running stream.
- **Audio Overlay (revised)** — dropdown audio overlay di form stream sekarang ambil dari tabel `audio_tracks`, bukan dari video library. Lebih bersih dan tidak campur aduk dengan video.
- **Performance fix** — kolom baru `videos.has_audio` (cached dari ffprobe saat upload) supaya `streamManager.startStream()` tidak perlu probe sync setiap stream start / playlist advance.

### Added — Audio Overlay
- **Audio Overlay untuk streaming** — pilih audio track (musik background) yang di-mix dengan video saat live streaming. Audio di-loop otomatis (independen dari video loop). Volume bisa diatur (0.0 - 1.0, default 0.3). Tersedia di Single Video dan Playlist stream. Kalau video tidak punya audio track, overlay jadi satu-satunya audio. Kalau video punya audio, keduanya di-mix via FFmpeg `amix` filter. Kolom baru: `streams.audio_id` (FK ke `audio_tracks`), `streams.audio_volume`.

### Added — Loop tool logging
- **Loop job logging** — log FFmpeg untuk fitur Loop sekarang bisa dilihat dari UI (tombol 📄 di active jobs + section "Recent errors" di halaman Loop). Job ID pakai timestamp (tidak reset setelah restart). Kolom baru `videos.loop_job_id` untuk tracking log file setelah job selesai. Endpoint baru: `GET /looper/:jobId/log`, `GET /looper/video/:videoId/log`.

### Added — Loop tool
- **Video Loop** — perpanjang clip pendek jadi video panjang (30 menit - 24 jam) untuk 24/7 livestream. Accessible via sidebar "Loop" di bawah Streams. Pilih video sumber, target durasi (preset: 30m/1h/2h/3h/6h/12h/24h + custom menit), optional custom title. Dua mode:
  - **Smooth mode (default)** — 2-phase pipeline: phase 1 re-encode clip pendek jadi "seamless unit" dengan FFmpeg `xfade` + `acrossfade` di loop boundary (crossfade 1 detik antara tail + head). Phase 2 `-stream_loop -1 -c copy` seamless unit ke durasi target. Hasilnya: transisi loop tidak kelihatan sama sekali — mata tidak bisa catch frame jump karena join-nya ada di tengah crossfade. Butuh clip minimal ~2 detik (kalau lebih pendek, crossfade di-auto-shrink ke floor(L/3) detik).
  - **Fast mode** — single FFmpeg pass, `-stream_loop -1 -c copy`. Tidak re-encode sama sekali, super cepat (detik). Ada visible jump di loop boundary — cocok kalau source naturally start≈end atau kamu prioritas speed.
- Progress bar weighted antara phase (0-60% phase 1, 60-100% phase 2 untuk smooth mode). Speed factor + ETA + phase label update tiap 2 detik via polling `/looper/progress`. Cancel mid-run tersedia. Output jadi video baru di Library (tidak menimpa source) dengan status `transcoding` → `ready`, auto-thumbnail, inherit folder & resolution dari source. Module `src/looper.js`, route `/looper`, view `views/looper.ejs`. Catatan: untuk fireplace/ambient visuals dari Veo, smooth mode direkomendasikan karena AI clips jarang seamless secara natural.

### Added — Video library & organization
- **Video Folders** — organisasi library video dengan folder (mirip File Explorer). Create/rename/delete folder, move video antar folder, filter library per folder. Upload langsung ke folder aktif. Bulk actions per folder: Prepare all, Create playlist dari folder, Delete semua videos. Tabel baru `folders`, kolom baru `videos.folder_id`.
- **Video Thumbnails** — auto-generate thumbnail 1280×720 JPEG dari frame video saat upload dan setelah Prepare. Extract frame di ~10% durasi (min 1s, max 30s), fallback ke frame 0 kalau seek gagal. Async via `setImmediate()` supaya tidak blocking upload response. Display 160×90 di library table, 60×34 di playlist picker, 80×45 di playlist items. Manual regen + bulk script `scripts/generate-thumbs.js`. Disimpan di `public/uploads/thumbs/`, kolom baru `videos.thumbnail`.
- **Video Preview Player** — klik thumbnail di library buka modal dengan native HTML5 `<video>` + controls. Preload metadata untuk efficient load, browser handle range requests via Express static. Hover thumbnail menampilkan ▶ overlay.
- **Pagination library** — 20 video per halaman di `/videos` dengan smart ellipsis (`← Prev 1 … 4 5 [6] 7 8 … 20 Next →`). URL `?page=N`, compatible dengan `?folder=X`.

### Added — Playlist redesign
- **Create playlist dengan multi-video picker** — modal all-in-one. Bikin playlist baru sekaligus pilih beberapa video (checkbox + thumbnail + size + duration + search filter). Helper Select all / Clear + counter "N selected".
- **Manage playlist modal** — edit isi playlist lewat modal AJAX. Fetch state via `GET /playlists/:id/state.json`, save via `POST /playlists/:id/sync` (diff add/remove). Tidak perlu buka halaman detail.
- **Shuffle mode** — opsi shuffle di playlist. Kalau aktif, `advancePlaylist()` pick random video (exclude current). Bisa di-toggle dari modal create/edit. Kolom baru `playlists.shuffle`.
- **Collage thumbnail** — playlist list thumbnail adalah collage 2×2 dari 4 video pertama. Layout adaptif: 1 video = full, 2 = split, 3 = 1 besar + 2 stacked, 4+ = grid 2×2. Pure CSS grid, tidak generate composite image.

### Added — Streaming
- **Auto-Retry + Health Check** — FFmpeg crash (exit code non-zero) trigger auto-retry hingga 5x dengan exponential backoff (3s → 60s max + jitter). User stop = no retry (flag `retryStopped`). Retry attempt di `last_error`. Reset otomatis setelah stream berhasil jalan. Health check polling 30 detik detect stale stream (no FFmpeg output 5 menit) → SIGKILL → retry logic.
- **Stream Duration Timer** — live counter 🔴 2h 15m 30s via client-side JS. Update setiap 1 detik. Format adaptif (detik → menit → jam → hari). Tampil di `/streams/single`, `/streams/playlist`, Dashboard recent streams.
- **Stream Log modal** — view log FFmpeg via modal (bukan buka tab baru). Auto-refresh 3 detik untuk stream running, fetch once untuk idle. Toggle auto-scroll. Stream key selalu redacted.
- **Stream Edit modal** — edit config stream tanpa harus delete + recreate. Guard: tidak bisa edit kalau sedang running.
- **Icon-only stream actions** — replace Start/Stop/Log/Edit/Delete text buttons dengan `.btn-icon` variants + tooltip. Stream key input dengan show/hide toggle (eye icon, global handler).

### Added — History & monitoring
- **Stream History** — riwayat semua sesi streaming yang sudah selesai. Otomatis tercatat saat stream stop (manual atau natural finish) atau error via `saveHistory()` di `streamManager`. Halaman `/history` menampilkan stream name, video, platform, durasi, status, waktu. Bisa hapus per-entry atau clear all. **Minimum 10 detik durasi** untuk tercatat. Tabel baru `stream_history`.
- **SSE real-time dashboard** — `GET /api/events` endpoint push system snapshot setiap 3 detik (CPU, RAM, Disk, Network, Uptime). Client try SSE first, fallback ke polling `/api/system` on error. Auth via session cookie check (bukan `requireAuth`) untuk avoid session store locking.
- **Network throughput monitor** — baca `/proc/net/dev`, hitung delta bytes/sec antar tick. Per-connection `lastNet` untuk SSE, global `lastNetSample` untuk polling. Idle label kalau 0 B/s.
- **Disk usage monitor** — parse output `df` command, tampil di dashboard (used/total + percent).
- **Recent streams dashboard** — redesigned dengan thumbnail 140×79 + platform capitalized (YouTube/Facebook/Twitch) + icon actions (Start/Stop + external link).

### Added — Logging & deploy
- **HTTP request logger (morgan)** — NestJS-style custom format `[AwanStream] - date LOG METHOD URL status - Nms - IP: x` dengan colored status codes (2xx/3xx cyan, 4xx yellow, 5xx red), integer latency, skip static assets. IP detection via `x-forwarded-for` + `req.ip`.
- **GitLab CI/CD pipeline** — `.gitlab-ci.yml` dengan 3 stage: test (smoke + render-check), build (Docker image push ke Container Registry), deploy (SSH + docker compose up). Required variables: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_PATH`, `DEPLOY_SSH_KEY` (File type), `SESSION_SECRET`, `APP_PORT`, `APP_TZ`, `APP_TZ_LABEL`. Sanity check di `before_script` exit dengan pesan jelas kalau `DEPLOY_SSH_KEY` empty (Protected variable issue).
- **Dockerfile** multi-stage dengan `node:20-alpine` + `ffmpeg`. Image size ≈114 MB. Non-root user `awanstreamuser`. Healthcheck via HTTP GET `/login`.
- **docker-compose.yml** — volume mount `db/`, `logs/`, `public/uploads/` untuk persistence.

### Changed
- Dashboard redesign: stat cards dengan colored icons + system monitor SSE + recent streams dengan thumbnail + icon actions.
- Platform presets di `src/routes/streams.js` sekarang object `{ label, url }` dengan label capitalized. YouTube URL confirmed `rtmp://x.rtmp.youtube.com/live2` (letter `x`).
- Stream actions di tabel jadi icon-only dengan tooltip (sebelumnya text buttons).
- Playlist list dengan collage thumbnail 2×2 (sebelumnya plain text).
- Upload modal: video title field optional (auto-detect dari filename) + folder selector.

### Fixed
- SSE endpoint "login-login sendiri" bug — caused by `requireAuth` middleware redirect + session store locking saat multiple concurrent SSE. Fix: manual cookie check di endpoint SSE, tidak pakai middleware.
- FFmpeg "Unknown cover type" warning saat stream — via `-map 0:v:0 -map 0:a:0?` skip attachment stream.
- Timezone inconsistency — semua timestamp render via `formatTime()` helper dari `app.locals`, format `DD/MM/YYYY HH.mm.ss WIB` (Indonesian locale, 24-hour, dots separator).

### Removed / Reverted
- Chart.js dashboard — user decided "gak worth it ada chart dan import CDN", revert ke plain stat cards + system monitor.
- Chunked upload client-side — reverted ke simple XHR upload karena issue stuck. Backend endpoints dan `src/chunkUpload.js` **tetap ada** untuk future re-enable.

### Earlier features in this release cycle

- **Import video dari URL** — Google Drive, Mega.nz, MediaFire, direct link. Module: `src/downloader.js`. State `jobs: Map<jobId, ...>`. Video row di-insert dengan status `downloading` langsung, update ke `uploaded` setelah selesai.
- **Playlist management basic** — CRUD playlist + playlist_items (add/remove/reorder). Tabel baru: `playlists`, `playlist_items`.
- **Stream — Playlist mode** — halaman `/streams/playlist` terpisah dari single video. Auto-advance sequential dengan option `loop_playlist`.
- **Stream — Single Video split** — halaman `/streams/single` terpisah. Sidebar sub-menu: Single Video + Playlist.
- **Codec validation** sebelum stream start di Copy mode. `transcoder.validateCodec(path)` cek H.264 + AAC via ffprobe.
- **Auto-detect source resolution** — `transcoder.probeVideoInfo(path)` full media probe dalam satu call. Disimpan di `videos.src_width`, `src_height`, `src_fps`.
- **Auto-suffix duplicate titles** — `uniqueTitle(base)` append ` (2)`, ` (3)`, dst.
- **Job detail modal** — klik video yang transcoding buka modal dengan progress bar + log tail + ETA. Endpoint `GET /videos/:id/status`.
- **Sidebar layout** dengan sub-menus (Videos, Streams).
- **Custom confirm modal** replace `window.confirm()` — opt-in via `data-confirm="..."` attribute.
- **Toast notification** untuk flash messages, auto-dismiss 4 detik, URL cleanup via `history.replaceState`.
- **Upload progress bar** via XMLHttpRequest `upload.onprogress`.
- **Modal dialogs** native `<dialog>` untuk semua form.
- **Prepare button contextual** — "Prepare" / "Re-Prepare" / "Retry Prepare" berdasarkan status.
- **Prepare preset compatibility note** — live warning kalau preset > source (upscale).
- Dependency baru: `morgan` ^1.10 (HTTP logger), `axios` ^1.16 (HTTP download), `megajs` ^1.3 (Mega.nz download).
- Kolom baru: `streams.playlist_id`, `videos.src_width`, `src_height`, `src_fps`, `thumbnail`, `folder_id`, `playlists.shuffle`.
- Video status baru: `downloading`.
- Dokumentasi baru: `docs/features.md` (per-feature reference), update `AGENTS.md`, `docs/architecture.md`, `docs/codebase.md`, `docs/services.md`, `docs/deployment.md` (GitLab CI section).

## 2026-05-11

### Added
- **Prepare (one-shot transcode)** di halaman Videos. Preset: 720p30, 720p60, 1080p30, 1080p60 dengan pilihan x264 preset.
- Status state machine untuk video: `uploaded → transcoding → ready | error`.
- Module `src/transcoder.js` dengan `reconcileOnBoot()`.
- **Copy mode** di form stream (default) — streaming 0% CPU untuk video yang sudah di-Prepare.
- **Re-encode mode** di form stream (opsional) dengan opsi: bitrate, keyframe interval, x264 preset, untuk source yang belum di-Prepare.
- GOP enforcement saat re-encode via `-g`, `-keyint_min`, `-sc_threshold 0`, `-force_key_frames`.
- `bufsize` otomatis 2x bitrate.
- `-map 0:v:0 -map 0:a:0?` untuk skip attachment stream (menghilangkan warning "Unknown cover type").
- `-max_muxing_queue_size 1024` untuk stabilitas mux saat streaming panjang.
- Env vars `TZ` dan `TZ_LABEL`. Helper `formatTime(value)` di `app.locals` untuk render semua timestamp ke zona waktu lokal (default WIB).
- Script `scripts/ensure-tz-env.js` untuk menambahkan `TZ` / `TZ_LABEL` ke `.env` existing.
- Script `scripts/fix-video-status.js` untuk koreksi legacy row yang salah ditandai `ready` saat migrasi pertama.

### Changed
- Log streaming sekarang **me-redact stream key** di semua tulisan. `tailLog()` juga redact saat baca (defense in depth).
- Form stream kolom bitrate default naik dari `2500k` ke `4500k` + hint angka per resolusi.
- Default encoding mode pada form new stream: **Copy** (bukan Re-encode) karena workflow rekomendasi adalah Prepare dulu.

### Fixed
- Error YouTube "keyframe interval > 4 detik" — dengan Prepare (GOP 2 detik) atau Re-encode mode, keyframe sekarang konsisten 2 detik.
- Error YouTube "bitrate terlalu tinggi" — Prepare memotong bitrate ke target preset (default 4500k untuk 1080p30).
- Legacy row videos yang dimark `'ready'` otomatis via migrasi — sekarang default `'uploaded'` supaya tidak menyesatkan.

## 2026-05-11 — Initial

### Added
- Express + EJS web app dengan session auth (bcrypt + SQLite session store).
- Upload video via multer ke `public/uploads/` (max 5 GB, whitelist ekstensi).
- CRUD streams dengan preset RTMP URL: YouTube, Facebook, Twitch, custom.
- Start/stop live streaming via FFmpeg (`-c:v copy` default awal).
- Status state machine untuk stream: `idle → running → idle | error`.
- Live log per stream (file + endpoint `GET /streams/:id/log`).
- `streamManager.reconcileOnBoot()` untuk reset row running stale setelah restart.
- Dashboard dengan 3 stat + recent streams.
- Dark-theme single CSS file.
- Script `generate-secret.js`, `reset-password.js`, `scripts/smoke.js`.
