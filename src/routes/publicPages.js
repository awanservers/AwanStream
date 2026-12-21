const express = require('express');

const router = express.Router();

// Halaman publik tanpa login: homepage app (/about), kebijakan
// privasi (/privacy), dan syarat pakai (/terms). Google mewajibkan
// ketiganya untuk app OAuth External yang dipublish (menu Branding
// di Google Auth Platform): homepage harus menjelaskan fungsi app
// dan menautkan privacy policy, bukan hanya halaman login. Halaman
// ini sengaja TIDAK memeriksa sesi maupun keberadaan admin, supaya
// tetap terbuka untuk pengunjung (dan peninjau Google) kapan pun,
// termasuk sebelum setup pertama. Isinya statis: tidak ada data
// instalasi, channel, atau pengguna yang ditampilkan di sini.
router.get('/about', (req, res) => {
  res.render('about', { currentUser: null });
});

router.get('/privacy', (req, res) => {
  res.render('privacy', { currentUser: null });
});

router.get('/terms', (req, res) => {
  res.render('terms', { currentUser: null });
});

module.exports = router;
