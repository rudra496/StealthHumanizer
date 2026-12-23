import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const headers = (values: Record<string, string>) => new Headers(values);

afterEach(() => {
  vi.useRealTimers();
});

describe('rate-limit client IP resolution', () => {
  it('uses the configured trusted header exclusively', async () => {
    vi.resetModules();
    const { getClientIp } = await import('../../lib/rate-limit');

    expect(getClientIp(headers({ 'x-forwarded-for': '203.0.113.1', 'x-real-ip': '203.0.113.2', 'x-client-ip': '198.51.100.7' }), {
      TRUSTED_CLIENT_IP_HEADER: 'x-client-ip',
    })).toBe('198.51.100.7');
    expect(getClientIp(headers({ 'x-forwarded-for': '203.0.113.1' }), {
      TRUSTED_CLIENT_IP_HEADER: 'x-client-ip',
    })).toBe('unknown');
  });

  it('prefers Vercel platform headers over forwarded caller headers', async () => {
    vi.resetModules();
    const { getClientIp } = await import('../../lib/rate-limit');

    expect(getClientIp(headers({
      'x-vercel-forwarded-for': '198.51.100.8',
      'x-real-ip': '198.51.100.9',
      'x-forwarded-for': '203.0.113.1, 203.0.113.2',
    }), { VERCEL: '1' })).toBe('198.51.100.8');
    expect(getClientIp(headers({ 'cf-connecting-ip': '198.51.100.8' }), { VERCEL: '1' })).toBe('unknown');
  });

  it('uses the rightmost valid forwarded hop outside Vercel', async () => {
    vi.resetModules();
    const { getClientIp } = await import('../../lib/rate-limit');

    const first = getClientIp(headers({ 'x-forwarded-for': '192.0.2.1, 198.51.100.9' }), {});
    const second = getClientIp(headers({ 'x-forwarded-for': '203.0.113.45, 198.51.100.9' }), {});

    expect(first).toBe('198.51.100.9');
    expect(second).toBe(first);
  });

  it('normalizes bracketed, port-suffixed, and IPv4-mapped addresses', async () => {
    vi.resetModules();
    const { getClientIp } = await import('../../lib/rate-limit');

    expect(getClientIp(headers({ 'x-real-ip': '[2001:0db8::1]:443' }), {})).toBe('2001:db8::1');
    expect(getClientIp(headers({ 'x-real-ip': '192.0.2.10:443' }), {})).toBe('192.0.2.10');
    expect(getClientIp(headers({ 'x-real-ip': '::ffff:192.0.2.10' }), {})).toBe('192.0.2.10');
  });

  it('rejects arbitrary and oversized header values instead of using them as keys', async () => {
    vi.resetModules();
    const { getClientIp } = await import('../../lib/rate-limit');

    expect(getClientIp(headers({ 'x-forwarded-for': 'not-an-ip', 'x-real-ip': '<script>bad</script>' }), {})).toBe('unknown');
    expect(getClientIp(headers({ 'x-forwarded-for': 'x'.repeat(3000) }), {})).toBe('unknown');
  });
});

describe('rate-limit store capacity', () => {
  it('evicts the oldest bucket deterministically at capacity', async () => {
    vi.resetModules();
    const { checkRateLimit, RATE_LIMIT_MAX_BUCKETS } = await import('../../lib/rate-limit');
    const prefix = `capacity-${Date.now()}-`;

    for (let index = 0; index < RATE_LIMIT_MAX_BUCKETS; index++) {
      checkRateLimit(`${prefix}${index}`, 1, 60_000);
    }
    checkRateLimit(`${prefix}new`, 1, 60_000);

    expect(checkRateLimit(`${prefix}0`, 1, 60_000).allowed).toBe(true);
  });

  it('purges expired buckets before evicting an active bucket', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.resetModules();
    const { checkRateLimit, RATE_LIMIT_MAX_BUCKETS } = await import('../../lib/rate-limit');
    const prefix = `expired-${Date.now()}-`;
    const active = `${prefix}active`;

    checkRateLimit(active, 1, 10_000);
    for (let index = 0; index < RATE_LIMIT_MAX_BUCKETS - 1; index++) {
      checkRateLimit(`${prefix}${index}`, 1, 1);
    }
    vi.setSystemTime(2_000);
    checkRateLimit(`${prefix}new`, 1, 60_000);

    expect(checkRateLimit(active, 1, 10_000).allowed).toBe(false);
  });
});

describe('rate-limit route wiring', () => {
  it('uses the centralized resolver in every route that checks rate limits', () => {
    const routes = [
      'alternative', 'detect', 'grammar', 'humanize-batch', 'humanize-job', 'humanize', 'model-score', 'rehumanize', 'upload',
    ];

    for (const route of routes) {
      const source = readFileSync(resolve(process.cwd(), `app/api/${route}/route.ts`), 'utf8');
      expect(source, route).toContain('getClientIp(request.headers)');
      expect(source, route).not.toMatch(/headers\.get\(['"]x-forwarded-for|headers\.get\(['"]x-real-ip/);
    }
  });
});