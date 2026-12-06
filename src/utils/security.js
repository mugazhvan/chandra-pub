const net = require('net');

const MAX_URL_LENGTH = 2048;
const MAX_QUERY_LENGTH = 300;
const SAFE_ALLOWED_MENTIONS = { parse: [] };

const rateBuckets = new Map();

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateIpv6(ip) {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
  if (normalized.startsWith('fe80:')) return true; // Link-local
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  return false;
}

/**
 * Validate that a user-supplied URL is a public http/https URL (blocks SSRF, file://, CLI flags).
 */
function isSafePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || trimmed.startsWith('-')) return false;
  if (/[\x00-\x1F\x7F]/.test(trimmed)) return false;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }

  const ipType = net.isIP(host);
  if (ipType === 4 && isPrivateIpv4(host)) return false;
  if (ipType === 6 && isPrivateIpv6(host)) return false;

  return true;
}

function assertSafePublicUrl(rawUrl) {
  if (!isSafePublicUrl(rawUrl)) {
    throw new Error('Blocked unsafe or non-public URL.');
  }
  return rawUrl.trim();
}

/**
 * Strip control characters and enforce maximum length on search queries.
 */
function sanitizeQuery(rawQuery) {
  if (typeof rawQuery !== 'string') return '';
  return rawQuery
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
}

/**
 * Redact proxy credentials, tokens, and internal filesystem paths from error messages.
 */
function sanitizeErrorMessage(err, maxLen = 260) {
  const raw = typeof err === 'string' ? err : err?.message || 'Unknown error';
  const cleaned = raw
    .replace(/(https?|socks5h?|socks4a?):\/\/[^:\s/]+:[^@\s]+@/gi, '$1://[REDACTED]@')
    .replace(/[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g, '[REDACTED]')
    .replace(/(?:[A-Za-z]:\\|\/home\/container\/|\/tmp\/)[^\s'"]+/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Sliding-window per-key rate limiter. Returns { allowed, retryAfterMs }.
 */
function checkRateLimit(bucketName, key, maxRequests, windowMs) {
  let bucket = rateBuckets.get(bucketName);
  if (!bucket) {
    bucket = new Map();
    rateBuckets.set(bucketName, bucket);
  }

  const now = Date.now();
  const timestamps = (bucket.get(key) || []).filter((t) => now - t < windowMs);

  if (timestamps.length >= maxRequests) {
    const oldest = timestamps[0];
    return { allowed: false, retryAfterMs: Math.max(windowMs - (now - oldest), 500) };
  }

  timestamps.push(now);
  bucket.set(key, timestamps);

  // Prevent unbounded growth across long uptimes
  if (bucket.size > 2000) {
    for (const [k, list] of bucket) {
      if (!list.length || now - list[list.length - 1] >= windowMs) {
        bucket.delete(k);
      }
    }
  }

  return { allowed: true, retryAfterMs: 0 };
}

module.exports = {
  SAFE_ALLOWED_MENTIONS,
  isSafePublicUrl,
  assertSafePublicUrl,
  sanitizeQuery,
  sanitizeErrorMessage,
  checkRateLimit,
};
