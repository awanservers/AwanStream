const express = require('express');
const { db } = require('../db');
const { guardNumericParams } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const { parseScheduleTime } = require('../scheduleTime');

const router = express.Router();
// Path ids digit-only: /history/1e3/delete must not delete entry 1000.
guardNumericParams(router, ['id'], { back: '/history', label: 'Riwayat' });

router.get('/', (req, res) => {
  // Epoch order (round 21): text order put space/offset
  // stopped_at in the wrong place and impossible dates
  // first; unreadable times sort last, never normalised.
  const history = db.prepare('SELECT * FROM stream_history').all()
    .sort((a, b) => {
      const am = parseScheduleTime(a.stopped_at)
        ?? parseScheduleTime(a.started_at);
      const bm = parseScheduleTime(b.stopped_at)
        ?? parseScheduleTime(b.started_at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return bm - am;
    }).slice(0, 100);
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
