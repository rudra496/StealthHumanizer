import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as humanizePost } from '../../app/api/humanize/route';
import { POST as rehumanizePost } from '../../app/api/rehumanize/route';
import { generateWithProvider } from '@/lib/server/providers-runtime';

vi.mock('@/lib/prompts', () => ({
  getRehumanizePrompt: vi.fn(() => 'rewrite'),
  getSystemPrompt: vi.fn(() => 'system'),
  getSelfCheckPrompt: vi.fn(() => 'self check'),
  getCorpusAwareSystemPrompt: vi.fn(() => 'system'),
}));

vi.mock('@/lib/providers', () => ({
  getProvider: vi.fn(() => ({ name: 'Test provider', defaultModel: 'test-model' })),
  isCliOnlyProvider: vi.fn(() => false),
}));

vi.mock('@/lib/server/providers-runtime', () => ({
  generateWithProvider: vi.fn(async () => 'A revised sentence.'),
}));

vi.mock('@/lib/postprocess', () => ({
  postprocess: vi.fn((text: string) => text),
  corpusAwarePostprocess: vi.fn((text: string) => text),
  safeClean: vi.fn((text: string) => text),
  intensityPostprocess: vi.fn((text: string) => text),
  scrubAIText: vi.fn((text: string) => text),
}));

vi.mock('@/lib/detector', () => ({
  detectAI: vi.fn(() => ({ score: 50, sentences: [{ score: 50 }] })),
  calibrateWithCorpus: vi.fn(),
}));

vi.mock('@/lib/rehumanize', () => ({
  chooseImprovedRewrite: vi.fn((original: string, candidate?: string) => candidate || original),
  parseRehumanizedLines: vi.fn(() => ['A revised sentence.']),
  replaceSentencesInText: vi.fn((text: string) => text),
  localRehumanizeSentence: vi.fn((text: string) => text),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(() => ({ allowed: true, remaining: 100, resetAt: Date.now() + 60_000 })),
  getClientIp: vi.fn(() => '198.51.100.1'),
}));

vi.mock('@/lib/server/rudra-free', () => ({
  humanizeWithRudra: vi.fn(async () => ({ text: 'A revised sentence.' })),
  isRudraHumanizerConfigured: vi.fn(() => true),
}));

vi.mock('@/lib/academic-inversion', () => ({
  refineAcademicSentences: vi.fn(async () => ['A revised sentence.']),
  runAcademicInversion: vi.fn(async () => ({ text: 'A revised sentence.' })),
}));

vi.mock('@/lib/style-model', () => ({
  loadStyleModelAsync: vi.fn(),
  loadStyleModel: vi.fn(),
  hasStyleModel: vi.fn(() => false),
}));

vi.mock('@/lib/chain', () => ({ chainModels: vi.fn() }));
vi.mock('@/lib/humanize-transforms', () => ({ applyHumanizeTransforms: vi.fn((text: string) => text) }));
vi.mock('@/lib/server/humanization-governance', () => ({
  appendAuditLog: vi.fn(),
  applyRewriteRegressionGuard: vi.fn(),
  buildConfidenceReport: vi.fn(),
  enforceSafetyPolicy: vi.fn(),
}));
vi.mock('@/lib/server/model-runtime', () => ({ scoreHumanLikeness: vi.fn() }));
vi.mock('@/lib/batch', () => ({ asyncMapConcurrent: vi.fn() }));
vi.mock('@/lib/storage', () => ({ countWords: vi.fn(() => 1), chunkText: vi.fn((text: string) => [text]) }));
vi.mock('@/lib/text-utils', () => ({ buildSentenceResults: vi.fn() }));
vi.mock('@/lib/semantic-fidelity', () => ({ assessSemanticFidelity: vi.fn() }));
vi.mock('@/lib/observability', () => ({ estimateRunCost: vi.fn() }));

vi.mock('@/lib/validation', () => ({
  createRequestId: vi.fn(() => 'request-id'),
  humanizeSchema: {},
  logRequestError: vi.fn(),
  parseJsonBody: vi.fn(async (request: Request) => ({ ok: true, data: await request.json() })),
  validationError: vi.fn((code: string, message: string, requestId: string) => ({ code, message, requestId })),
}));

afterEach(() => {
  vi.clearAllMocks();
});

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('humanization API provider UX', () => {
  it('accepts keyless LM Studio requests using the configured provider ID', async () => {
    const response = await rehumanizePost(jsonRequest('/api/rehumanize', {
      flaggedSentences: ['An original sentence.'],
      model: 'lm-studio',
    }) as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(generateWithProvider).toHaveBeenCalledWith(
      'lm-studio', undefined, expect.any(String), '', expect.objectContaining({ model: 'test-model' }),
    );
  });

  it('explains that the selected remote provider requires an API key', async () => {
    const response = await humanizePost(jsonRequest('/api/humanize', {
      text: 'An original sentence.',
      model: 'openai',
    }) as never);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.message).toMatch(/API key is required/i);
    expect(body.message).not.toContain('Missing required fields');
  });
});