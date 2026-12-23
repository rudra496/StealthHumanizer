import { isIP } from 'node:net';

/**
 * Simple in-memory rate limiter per IP.
 * Tracks request counts within a sliding time window.
 */

interface RateBucket {
  count: number;
  resetAt: number;
}

const store = new Map<string, RateBucket>();
export const RATE_LIMIT_MAX_BUCKETS = 10_000;

// Clean up expired entries every 2 minutes
let lastCleanup = Date.now();
const CLEANUP_INTERVAL = 120_000;

function cleanup() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL) return;
  lastCleanup = now;
  purgeExpired(now);
}

function purgeExpired(now: number) {
  for (const [key, bucket] of store) {
    if (now >= bucket.resetAt) store.delete(key);
  }
}

function normalizeIp(value: string | null): string | null {
  if (!value || value.length > 64) return null;
  let candidate = value.trim();
  const bracketed = candidate.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
  if (bracketed) {
    if (bracketed[2] && Number(bracketed[2]) > 65_535) return null;
    candidate = bracketed[1];
  } else if (isIP(candidate) === 0) {
    const ipv4WithPort = candidate.match(/^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/);
    if (!ipv4WithPort || Number(ipv4WithPort[2]) > 65_535 || isIP(ipv4WithPort[1]) !== 4) return null;
    candidate = ipv4WithPort[1];
  }

  const family = isIP(candidate);
  if (family === 4) return candidate.split('.').map((part) => String(Number(part))).join('.');
  if (family !== 6) return null;

  const mappedIpv4 = candidate.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mappedIpv4 && isIP(mappedIpv4[1]) === 4) return mappedIpv4[1].split('.').map((part) => String(Number(part))).join('.');
  const mappedHex = candidate.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16);
    const low = Number.parseInt(mappedHex[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }

  try {
    return new URL(`http://[${candidate}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
}

function rightmostIp(value: string | null): string | null {
  if (!value || value.length > 2_048) return null;
  const candidates = value.split(',');
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = normalizeIp(candidates[index].trim());
    if (candidate) return candidate;
  }
  return null;
}

function singleIp(value: string | null): string | null {
  return normalizeIp(value);
}

export function getClientIp(
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): string {
  const configuredHeader = env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase();
  if (configuredHeader) {
    if (!/^[a-z0-9-]+$/.test(configuredHeader)) return 'unknown';
    return rightmostIp(headers.get(configuredHeader)) || 'unknown';
  }

  if (env.VERCEL) {
    return rightmostIp(headers.get('x-vercel-forwarded-for'))
      || singleIp(headers.get('x-real-ip'))
      || rightmostIp(headers.get('x-forwarded-for'))
      || 'unknown';
  }

  return rightmostIp(headers.get('x-forwarded-for'))
    || singleIp(headers.get('x-real-ip'))
    || 'unknown';
}

function makeRoom(now: number) {
  if (store.size < RATE_LIMIT_MAX_BUCKETS) return;
  purgeExpired(now);
  if (store.size >= RATE_LIMIT_MAX_BUCKETS) {
    const oldest = store.keys().next();
    if (!oldest.done) store.delete(oldest.value);
  }
  lastCleanup = now;
}

export function checkRateLimit(
  ip: string,
  maxRequests: number = 30,
  windowMs: number = 60_000,
): { allowed: boolean; remaining: number } {
  cleanup();

  const now = Date.now();
  let bucket = store.get(ip);

  if (!bucket || now >= bucket.resetAt) {
    if (bucket) store.delete(ip);
    makeRoom(now);
    bucket = { count: 0, resetAt: now + windowMs };
    store.set(ip, bucket);
  }

  bucket.count++;
  const remaining = Math.max(0, maxRequests - bucket.count);
  return { allowed: bucket.count <= maxRequests, remaining };
}
