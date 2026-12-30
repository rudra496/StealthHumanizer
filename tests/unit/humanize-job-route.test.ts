import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '../../app/api/humanize-job/route';

const mocks = vi.hoisted(() => ({
  rudraFetch: vi.fn(),
  isRudraHumanizerConfigured: vi.fn(() => true),
}));

vi.mock('@/lib/server/rudra-free', () => mocks);

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function postRequest(text = 'A request to rewrite.', ip = '198.51.100.70'): NextRequest {
  return new NextRequest('http://localhost/api/humanize-job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-real-ip': ip },
    body: JSON.stringify({ text }),
  });
}

function getRequest(ip = '198.51.100.70'): NextRequest {
  return new NextRequest('http://localhost/api/humanize-job?id=abcdef', { headers: { 'x-real-ip': ip } });
}

describe('humanize job route rate limiting', () => {
  it('limits POST start requests and keeps GET polling in a separate bucket', async () => {
    mocks.rudraFetch.mockImplementation(async (path: string) => new Response(
      JSON.stringify(path.endsWith('/start') ? { id: 'abcdef' } : { status: 'running' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    for (let index = 0; index < 30; index++) {
      expect((await POST(postRequest())).status).toBe(200);
    }
    const limitedPost = await POST(postRequest());
    expect(limitedPost.status).toBe(429);
    expect(mocks.rudraFetch).toHaveBeenCalledTimes(30);

    for (let index = 0; index < 120; index++) {
      expect((await GET(getRequest())).status).toBe(200);
    }
    expect((await GET(getRequest())).status).toBe(429);
    expect(mocks.rudraFetch).toHaveBeenCalledTimes(150);
  });
});

describe('humanize job route error responses', () => {
  it('returns a generic busy message for start failures without echoing upstream bodies', async () => {
    mocks.rudraFetch.mockResolvedValue(new Response(
      JSON.stringify({ error: 'secret upstream credential and private stack' }),
      { status: 429, headers: { 'Content-Type': 'application/json' } },
    ));

    const response = await POST(postRequest(undefined, '198.51.100.71'));
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error).toMatch(/busy.*429/i);
    expect(body.error).not.toMatch(/secret upstream credential|private stack/);
  });

  it('returns a fixed message when the shuttle throws and logs the internal detail', async () => {
    mocks.rudraFetch.mockRejectedValue(new Error('private tunnel host and token=secret-value'));
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await POST(postRequest(undefined, '198.51.100.72'));
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error).toContain('502');
    expect(body.error).not.toMatch(/private tunnel|secret-value/);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('private tunnel'));
  });

  it('sanitizes only string errors in successful GET passthrough payloads', async () => {
    const syntheticKey = ['sk', '12345678901234567890'].join('-');
    mocks.rudraFetch.mockResolvedValue(new Response(JSON.stringify({
      status: 'failed',
      error: `<b>Invalid API key</b> Bearer abcdefghijklmnop token=${syntheticKey}`,
      humanized: 'The result uses a key phrase unchanged.',
      count: 2,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const response = await GET(getRequest('198.51.100.73'));
    const body = await response.json();

    expect(body.error).toContain('Invalid API key');
    expect(body.error).not.toContain('<b>');
    expect(body.error).not.toContain('abcdefghijklmnop');
    expect(body.error).not.toContain(syntheticKey);
    expect(body.humanized).toBe('The result uses a key phrase unchanged.');
    expect(body.count).toBe(2);
  });
});