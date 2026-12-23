import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/api/humanize-batch/route';
import { generateWithProvider } from '@/lib/server/providers-runtime';

vi.mock('@/lib/server/providers-runtime', () => ({
  generateWithProvider: vi.fn(async () => 'A rewritten sentence.'),
}));
vi.mock('@/lib/providers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/providers')>(),
  isCliOnlyProvider: vi.fn(() => false),
}));
vi.mock('@/lib/prompts', () => ({ getSystemPrompt: vi.fn(() => 'rewrite') }));
vi.mock('@/lib/postprocess', () => ({ postprocess: vi.fn((text: string) => text) }));
vi.mock('@/lib/detector', () => ({ detectAI: vi.fn(() => ({ score: 45 })) }));
vi.mock('@/lib/batch', () => ({
  asyncMapConcurrent: async (items: unknown[], handler: (item: unknown, index: number) => Promise<unknown>) =>
    Promise.all(items.map(handler)),
}));

afterEach(() => {
  vi.clearAllMocks();
});

function batchRequest(ipChain: string, text = 'A sentence to rewrite.'): Request {
  return new Request('http://localhost/api/humanize-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ipChain },
    body: JSON.stringify({ texts: [text], model: 'openai', apiKey: 'sk-test-provider-key-123456' }),
  });
}

describe('humanize batch route error sanitization', () => {
  it('redacts provider credentials and markup from per-item errors', async () => {
    vi.mocked(generateWithProvider).mockRejectedValueOnce(new Error(
      '<b>Provider failed</b> key=sk-test-provider-key-123456 token=secret-value',
    ));

    const response = await POST(batchRequest('198.51.100.21') as never);
    const body = await response.json();

    expect(body.data.results[0].error).toContain('Provider failed');
    expect(body.data.results[0].error).not.toMatch(/<b>|sk-test-provider-key-123456|secret-value/);
  });
});

describe('humanize batch route IP rate limiting', () => {
  it('does not let changing spoofed left-hand X-Forwarded-For entries evade the limit', async () => {
    vi.mocked(generateWithProvider).mockResolvedValue('A rewritten sentence.');

    for (let index = 0; index < 30; index++) {
      expect((await POST(batchRequest(`203.0.113.${index + 1}, 198.51.100.22`) as never)).status).toBe(200);
    }
    const response = await POST(batchRequest('192.0.2.90, 198.51.100.22') as never);

    expect(response.status).toBe(429);
  });
});