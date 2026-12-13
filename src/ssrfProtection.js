// SSRF Protection utility for AwanStream.
// Validates IP addresses, hostnames, protocols, and provides safe HTTP agents
// that prevent SSRF, Cloud Metadata extraction, and DNS rebinding attacks.

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const axios = require('axios');

/**
 * Checks whether an IPv4 address string is private, loopback, link-local,
 * multicast, or reserved.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIPv4(ip) {
  const parts = ip.split('.').map(p => parseInt(p, 10));
  if (parts.length !== 4 || parts.some(n => isNaN(n) || n < 0 || n > 255)) {
    return true; // invalid IPv4 string, treat as unsafe
  }
  const [b0, b1, b2] = parts;

  // 0.0.0.0/8 (Current network / "this" host)
  if (b0 === 0) return true;

  // 10.0.0.0/8 (Private network)
  if (b0 === 10) return true;

  // 127.0.0.0/8 (Loopback)
  if (b0 === 127) return true;

  // 100.64.0.0/10 (Carrier-Grade NAT)
  if (b0 === 100 && (b1 >= 64 && b1 <= 127)) return true;

  // 169.254.0.0/16 (Link-Local, AWS/GCP/Azure Metadata: 169.254.169.254)
  if (b0 === 169 && b1 === 254) return true;

  // 172.16.0.0/12 (Private network: 172.16.0.0 - 172.31.255.255)
  if (b0 === 172 && (b1 >= 16 && b1 <= 31)) return true;

  // 192.0.0.0/24 (IETF Protocol Assignments)
  if (b0 === 192 && b1 === 0 && b2 === 0) return true;

  // 192.0.2.0/24 (TEST-NET-1)
  if (b0 === 192 && b1 === 0 && b2 === 2) return true;

  // 192.168.0.0/16 (Private network)
  if (b0 === 192 && b1 === 168) return true;

  // 198.18.0.0/15 (Network Benchmark Tests)
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;

  // 198.51.100.0/24 (TEST-NET-2)
  if (b0 === 198 && b1 === 51 && b2 === 100) return true;

  // 203.0.113.0/24 (TEST-NET-3)
  if (b0 === 203 && b1 === 0 && b2 === 113) return true;

  // 224.0.0.0/4 (Multicast: 224.0.0.0 - 239.255.255.255)
  if (b0 >= 224 && b0 <= 239) return true;

  // 240.0.0.0/4 (Reserved / Future Use: 240.0.0.0 - 255.255.255.254)
  if (b0 >= 240) return true;

  // 255.255.255.255 (Broadcast)
  if (ip === '255.255.255.255') return true;

  return false;
}

/**
 * Checks whether an IPv6 address string is private, loopback, link-local,
 * multicast, or IPv4-mapped private.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIPv6(ip) {
  const normalized = ip.toLowerCase().trim();

  // Loopback / Unspecified
  if (normalized === '::1' || normalized === '::' || normalized === '0:0:0:0:0:0:0:1' || normalized === '0:0:0:0:0:0:0:0') {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:x.x.x.x or ::ffff:hex:hex)
  if (normalized.startsWith('::ffff:')) {
    const rest = normalized.slice(7);
    if (net.isIPv4(rest)) {
      return isPrivateOrReservedIPv4(rest);
    }
    // Hex notation e.g. ::ffff:7f00:1
    const hexParts = rest.split(':');
    if (hexParts.length === 2) {
      const p1 = parseInt(hexParts[0], 16);
      const p2 = parseInt(hexParts[1], 16);
      if (!isNaN(p1) && !isNaN(p2)) {
        const v4 = `${(p1 >> 8) & 0xff}.${p1 & 0xff}.${(p2 >> 8) & 0xff}.${p2 & 0xff}`;
        return isPrivateOrReservedIPv4(v4);
      }
    }
    return true;
  }

  // Unique Local Address (ULA) fc00::/7 (fc00:: - fdff::)
  if (/^f[cd][0-9a-f]{2}:/i.test(normalized)) {
    return true;
  }

  // Link-Local fe80::/10 (fe80:: - febf::)
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) {
    return true;
  }

  // Multicast ff00::/8
  if (/^ff[0-9a-f]{2}:/i.test(normalized)) {
    return true;
  }

  // Discard prefix 100::/64
  if (normalized.startsWith('100:')) {
    return true;
  }

  return false;
}

/**
 * Universal IP check.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIP(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const ipType = net.isIP(ip);
  if (ipType === 4) return isPrivateOrReservedIPv4(ip);
  if (ipType === 6) return isPrivateOrReservedIPv6(ip);
  return true; // Not an IP, treat as unsafe for direct IP checks
}

/**
 * Validates a target URL string against SSRF:
 * - Scheme must be http: or https:
 * - Hostname cannot be localhost, .local, .internal, etc.
 * - Resolves all DNS records and asserts none are private/reserved.
 * @param {string} urlString
 * @param {object} [options]
 * @param {function} [options.dnsLookup] - optional DNS lookup override (for testing)
 * @returns {Promise<{ parsedUrl: URL, addresses: Array<{address: string, family: number}> }>}
 */
async function validateUrl(urlString, options = {}) {
  if (!urlString || typeof urlString !== 'string') {
    throw new Error('SSRF: URL tidak valid');
  }

  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch (err) {
    throw new Error('SSRF: Format URL tidak valid');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF: Protokol "${parsed.protocol}" tidak diizinkan. Hanya http: dan https: yang diperbolehkan.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Error('SSRF: Hostname kosong');
  }

  // Check forbidden hostname patterns
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    throw new Error(`SSRF: Akses ke hostname "${hostname}" dilarang`);
  }

  // If hostname is an IP literal (including IPv6 in brackets e.g. [::1])
  let cleanHost = hostname;
  if (cleanHost.startsWith('[') && cleanHost.endsWith(']')) {
    cleanHost = cleanHost.slice(1, -1);
  }

  const ipFamily = net.isIP(cleanHost);
  if (ipFamily !== 0) {
    if (isPrivateOrReservedIP(cleanHost)) {
      throw new Error(`SSRF: Akses ke alamat IP privat/reserved "${cleanHost}" dilarang`);
    }
    return {
      parsedUrl: parsed,
      addresses: [{ address: cleanHost, family: ipFamily }],
    };
  }

  // Resolve hostname via DNS
  const lookupFn = options.dnsLookup || (async (h) => {
    return await dns.promises.lookup(h, { all: true });
  });

  let addresses = [];
  try {
    addresses = await lookupFn(hostname);
  } catch (dnsErr) {
    throw new Error(`SSRF: Gagal melakukan resolusi DNS untuk "${hostname}": ${dnsErr.message}`);
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`SSRF: Hostname "${hostname}" tidak dapat diresolusi`);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIP(entry.address)) {
      throw new Error(`SSRF: Hostname "${hostname}" teresolusi ke IP privat/reserved "${entry.address}"`);
    }
  }

  return { parsedUrl: parsed, addresses };
}

/**
 * Creates custom http and https Agents that enforce safe IP lookup
 * at socket connection time, mitigating DNS rebinding attacks.
 * @param {object} [options]
 * @param {function} [options.dnsLookup] - optional DNS lookup override
 */
function createSafeAgents(options = {}) {
  const customLookup = (hostname, opts, callback) => {
    // If hostname is already an IP (including bracketed IPv6)
    let cleanHost = hostname;
    if (typeof cleanHost === 'string' && cleanHost.startsWith('[') && cleanHost.endsWith(']')) {
      cleanHost = cleanHost.slice(1, -1);
    }

    if (net.isIP(cleanHost)) {
      if (isPrivateOrReservedIP(cleanHost)) {
        return callback(new Error(`SSRF: Akses ke IP privat dilarang (${cleanHost})`));
      }
      return callback(null, cleanHost, net.isIP(cleanHost));
    }

    // Resolve domain
    const resolver = options.dnsLookup
      ? (h, cb) => options.dnsLookup(h).then(res => cb(null, res)).catch(cb)
      : (h, cb) => dns.lookup(h, { all: true }, cb);

    resolver(hostname, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses || addresses.length === 0) {
        return callback(new Error(`SSRF: Resolusi DNS gagal untuk ${hostname}`));
      }
      const addrList = Array.isArray(addresses) ? addresses : [addresses];
      for (const item of addrList) {
        const addr = typeof item === 'string' ? item : item.address;
        if (isPrivateOrReservedIP(addr)) {
          return callback(new Error(`SSRF: IP privat terdeteksi untuk ${hostname} (${addr})`));
        }
      }
      const primary = addrList[0];
      const addrStr = typeof primary === 'string' ? primary : primary.address;
      const family = typeof primary === 'string' ? net.isIP(primary) : primary.family;
      return callback(null, addrStr, family);
    });
  };

  const httpAgent = new http.Agent({ keepAlive: false, lookup: customLookup });
  const httpsAgent = new https.Agent({ keepAlive: false, lookup: customLookup });

  return { httpAgent, httpsAgent, customLookup };
}

/**
 * Performs a safe Axios request with SSRF validation, anti-DNS rebinding agents,
 * and manual redirect validation up to maxRedirects (default 5).
 * @param {object} config - Axios request config
 * @param {object} [extra] - Extra options e.g. dnsLookup override
 * @returns {Promise<import('axios').AxiosResponse>}
 */
async function safeAxiosRequest(config, extra = {}) {
  let currentUrl = config.url;
  const maxRedirects = typeof config.maxRedirects === 'number' ? config.maxRedirects : 5;
  let redirectCount = 0;

  const { httpAgent, httpsAgent } = createSafeAgents(extra);

  while (true) {
    // Pre-validate current URL before connecting
    await validateUrl(currentUrl, extra);

    const mergedConfig = {
      ...config,
      url: currentUrl,
      httpAgent,
      httpsAgent,
      maxRedirects: 0, // Enforce manual redirect handling
      validateStatus: (status) => status >= 200 && status < 400,
    };

    let res;
    try {
      res = await axios(mergedConfig);
    } catch (err) {
      if (err.response && err.response.status >= 300 && err.response.status < 400) {
        res = err.response;
      } else {
        throw err;
      }
    }

    // Check for HTTP redirect status codes
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location;
      if (!location) {
        throw new Error(`SSRF: Redirect response status ${res.status} tanpa header Location`);
      }

      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new Error(`SSRF: Jumlah redirect melebihi batas maksimum (${maxRedirects})`);
      }

      // Resolve relative or absolute redirect URL against current URL
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch (uErr) {
        throw new Error(`SSRF: Location redirect tidak valid: ${location}`);
      }

      // If stream was opened, destroy it before following redirect
      if (res.data && typeof res.data.destroy === 'function') {
        res.data.destroy();
      }

      currentUrl = nextUrl;
      continue;
    }

    return res;
  }
}

module.exports = {
  isPrivateOrReservedIPv4,
  isPrivateOrReservedIPv6,
  isPrivateOrReservedIP,
  validateUrl,
  createSafeAgents,
  safeAxiosRequest,
};
