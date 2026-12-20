const express = require('express');
const { db } = require('../db');
const { guardNumericParams } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');

const router = express.Router();
// Path ids digit-only: /history/1e3/delete must not delete entry 1000.
guardNumericParams(router, ['id'], { back: '/history', label: 'Riwayat' });

router.get('/', (req, res) => {
  const history = db.prepare(`
    SELECT * FROM stream_history
    ORDER BY stopped_at DESC
    LIMIT 100
  `).all();
  res.render('history', {
    history,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/:id/delete', (req, res) => {
  const postedDel = validatePostedFields(db, req.body || {}, { req });
  if (postedDel.error) {
    return res.redirect('/history?error=' + encodeURIComponent(postedDel.error));
  }
  const deleted = db.prepare('DELETE FROM stream_history WHERE id=?').run(Number(req.params.id));
  if (deleted.changes === 0) {
    return res.redirect('/history?error=' + encodeURIComponent('Riwayat tidak ditemukan'));
  }
  res.redirect('/history?notice=Entry+deleted');
});

router.post('/clear', (req, res) => {
  const postedDel = validatePostedFields(db, req.body || {}, { req });
  if (postedDel.error) {
    return res.redirect('/history?error=' + encodeURIComponent(postedDel.error));
  }
  db.prepare('DELETE FROM stream_history').run();
  res.redirect('/history?notice=History+cleared');
});

module.exports = router;
