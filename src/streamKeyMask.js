// Stream key masking helpers.
//
// A stream key is a secret: the raw value must stay on the backend (FFmpeg
// needs it) and must never be rendered into HTML, data attributes, inline JS
// bootstrap or JSON responses. Use these helpers to hand views a masked copy.

const MASK_DOTS = '••••••••';

/**
 * Mask a stream key for display. Only the last 4 characters are revealed, and
 * only when the key is long enough (>= 12) that this leaks less than a third
 * of it. Shorter keys are fully masked.
 */
function maskStreamKey(key) {
  const k = String(key === undefined || key === null ? '' : key);
  if (!k) return '';
  return k.length >= 12 ? MASK_DOTS + k.slice(-4) : MASK_DOTS;
}

/**
 * Return a copy of a streams row that is safe to pass to a view / client:
 * `stream_key` is removed and `stream_key_masked` is added instead.
 */
function toClientStream(row) {
  if (!row || typeof row !== 'object') return row;
  const { stream_key, ...rest } = row;
  return { ...rest, stream_key_masked: maskStreamKey(stream_key) };
}

module.exports = { maskStreamKey, toClientStream, MASK_DOTS };

