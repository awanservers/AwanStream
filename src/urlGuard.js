// SSRF guard for user-supplied import URLs.
//
// Every HTTP(S) request for an import — including each redirect hop —
// must resolve to a public address. Validation happens twice: on the
// URL hostname before the request, and inside the DNS lookup the socket
// actually uses (safeLookup), so a DNS answer that changes between
// check and connect (rebinding) still cannot reach loopback, LAN, or
// cloud-metadata addresses.
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const axios = require('axios');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0)
      || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice('::ffff:'.length);
      return net.isIPv4(mapped) ? isPrivateIp(mapped) : true;
    }
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xff00) === 0xff00) return true;
    if (lower.startsWith('2001:db8')) return true;
    return false;
  }
  return true;
}

function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      return callback(new Error('Alamat tujuan tidak diizinkan: ' + hostname));
    }
    const family = net.isIPv6(hostname) ? 6 : 4;
    if (options && options.all) return callback(null, [{ address: hostname, family }]);
    return callback(null, hostname, family);
  }
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
      return callback(new Error('Alamat tujuan tidak diizinkan: ' + hostname));
    }
    if (options && options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

const safeHttpAgent = new http.Agent({ lookup: safeLookup });
const safeHttpsAgent = new https.Agent({ lookup: safeLookup });

function parseImportUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch (_) {
    throw new Error('URL tidak valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('URL harus http:// atau https://');
  }
  if (url.username || url.password) {
    throw new Error('URL dengan username/password tidak diizinkan.');
  }
  // URL keeps brackets around IPv6 hostnames: [::1] -> ::1
  // Trailing dots are the DNS root label (a dotted host is the same
  // host as its undotted form), so strip ALL of them before EVERY
  // check below - otherwise dotted localhost/local/removed hosts
  // would slip past the exact and suffix matches. Stripping only one
  // is not enough: a two-dot host would canonicalise to the one-dot
  // form, which still resolves and downloads. A host that is only
  // dots strips to empty, and an empty label anywhere else
  // (".example.com", "example..com") is invalid too; both are
  // rejected below instead of guessed at. The returned URL is
  // canonicalised to the stripped host so downstream hostname
  // matching (Drive detection) and the actual request see the same
  // host that was validated.
  const rawHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const host = rawHost.replace(/\.+$/, '');
  if (!host || host.startsWith('.') || host.includes('..')
      || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')
      || host === 'arpa' || host.endsWith('.arpa')) {
    throw new Error('Alamat tujuan tidak diizinkan.');
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    throw new Error('Alamat tujuan tidak diizinkan (IP privat/lokal).');
  }
  // Import Mega/MediaFire dihapus (keputusan user): host-nya ditolak
  // jelas di sini - termasuk subdomain unduhannya dan setiap hop
  // redirect (safeGet memvalidasi ulang tiap hop lewat fungsi ini) -
  // supaya URL lama tidak diam-diam terunduh sebagai direct link.
  // The .io entry is that service's official site domain (the .nz
  // one is its web app); both, plus the legacy .co.nz, are blocked
  // with subdomains.
  const removedImportHosts = ['mega.nz', 'mega.co.nz', 'mega.io', 'mediafire.com'];
  if (removedImportHosts.some((h) => host === h || host.endsWith('.' + h))) {
    throw new Error(
      'Import dari Mega/MediaFire tidak lagi didukung. ' +
      'Gunakan link Google Drive atau direct link file.');
  }
  if (host !== rawHost) url.hostname = host;
  return url;
}



// GET with manual redirects so every hop is re-validated, through agents
// whose DNS lookup validates the address actually connected to.
async function safeGet(rawUrl, options = {}) {
  let url = parseImportUrl(rawUrl);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await axios({
      method: 'GET',
      url: url.toString(),
      httpAgent: safeHttpAgent,
      httpsAgent: safeHttpsAgent,
      maxRedirects: 0,
      validateStatus: (s) => s < 400,
      timeout: 600000,
      ...options,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.location;
      if (res.data && typeof res.data.destroy === 'function') res.data.destroy();
      if (!location) throw new Error('Redirect tanpa tujuan.');
      if (hop === 5) throw new Error('Terlalu banyak redirect.');
      url = parseImportUrl(new URL(location, url).toString());
      continue;
    }
    return res;
  }
  throw new Error('Terlalu banyak redirect.');
}

module.exports = { isPrivateIp, parseImportUrl, safeGet, safeLookup, safeHttpAgent, safeHttpsAgent };
