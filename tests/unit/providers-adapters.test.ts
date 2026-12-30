import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithRetry, generateWithProvider, sanitizeProviderErrorMessage } from '../../lib/providers';
import { ModelProvider } from '../../lib/types';

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('provider fetch adapter', () => {
  it('does not retry server errors by default', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await fetchWithRetry(OPENAI_URL, {}, 100);

    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially before retrying retryable server errors', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response('busy', { status: 502 }))
      .mockResolvedValueOnce(new Response('ready', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const responsePromise = fetchWithRetry(OPENAI_URL, {}, 2_000, 2);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect((await responsePromise).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('cancels the discarded response body before retrying', async () => {
    vi.useFakeTimers();
    const retryableResponse = new Response('busy', { status: 503 });
    const cancelSpy = vi.spyOn(retryableResponse.body!, 'cancel');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(retryableResponse)
      .mockResolvedValueOnce(new Response('ready', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const responsePromise = fetchWithRetry(OPENAI_URL, {}, 2_000, 1);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(500);

    expect((await responsePromise).status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledOnce();
  });

  it('translates an aborted fetch into the actionable timeout message', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })));

    const resultPromise = fetchWithRetry(OPENAI_URL, {}, 1_000).catch((error: Error) => error);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await resultPromise;

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected provider timeout error');
    expect(error.message).toContain('provider took over 1s to respond');
  });

  it('keeps the timeout active while reading the response body', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.flushHeaders();
      setTimeout(() => response.end('late body'), 200);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();

    try {
      if (!address || typeof address === 'string') throw new Error('Loopback server did not bind');
      await expect(fetchWithRetry(`http://127.0.0.1:${address.port}/`, {}, 25))
        .rejects.toThrow('provider took over');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('returns a fully-read response with its metadata and no leftover timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('complete body', {
      status: 201,
      headers: { 'x-upstream': 'preserved' },
    })));

    const response = await fetchWithRetry(OPENAI_URL, {}, 1_000);

    expect(response.status).toBe(201);
    expect(response.headers.get('x-upstream')).toBe('preserved');
    expect(await response.text()).toBe('complete body');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports responses that cannot carry a body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));

    const response = await fetchWithRetry(OPENAI_URL, {}, 1_000);

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });
});

describe('provider API key and error handling', () => {
  it('rejects key-based provider calls before making a request when the key is missing', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'invalid authorization' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateWithProvider('openai', '', 'system', 'text'))
      .rejects.toThrow('API key is required for this provider');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['ollama', 'lm-studio', 'vllm'] as ModelProvider[])(
    'allows keyless local provider %s', async (provider) => {
      const fetchMock = vi.fn(async () => new Response(
        JSON.stringify({ choices: [{ message: { content: 'local result' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      vi.stubGlobal('fetch', fetchMock);

      await expect(generateWithProvider(provider, '', 'system', 'text')).resolves.toBe('local result');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('exempts CLI-only providers from the API-key requirement', async () => {
    await expect(generateWithProvider('claude-code', '', 'system', 'text'))
      .rejects.toThrow('CLI-runner providers');
  });

  it('maps upstream provider errors to their actionable message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'Invalid API key supplied' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )));

    await expect(generateWithProvider('openai', 'test-key', 'system', 'text'))
      .rejects.toThrow('Invalid API key supplied');
  });

  it('redacts credential material and markup from provider error messages', () => {
    const syntheticKey = ['sk', '12345678901234567890'].join('-');
    const message = sanitizeProviderErrorMessage(
      `<b>Invalid API key supplied</b>: Bearer abcdefghijklmnop; key=${syntheticKey}`,
      ['private-provider-secret'],
    );

    expect(message).toContain('Invalid API key supplied');
    expect(message).not.toContain('<b>');
    expect(message).not.toContain('abcdefghijklmnop');
    expect(message).not.toContain(syntheticKey);
    expect(sanitizeProviderErrorMessage('x'.repeat(500))).toHaveLength(300);
  });

  it('does not expose the supplied provider key in adapter errors', async () => {
    const secret = 'private-provider-secret-123';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: `Invalid API key: ${secret}` } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )));

    await expect(generateWithProvider('openai', secret, 'system', 'text'))
      .rejects.toThrow('Invalid API key');
    await expect(generateWithProvider('openai', secret, 'system', 'text'))
      .rejects.not.toThrow(secret);
  });
});