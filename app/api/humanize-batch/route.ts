import { NextRequest, NextResponse } from 'next/server';
import { detectAI } from '@/lib/detector';
import { postprocess } from '@/lib/postprocess';
import { getSystemPrompt } from '@/lib/prompts';
import { generateWithProvider } from '@/lib/server/providers-runtime';
import { isCliOnlyProvider, sanitizeProviderErrorMessage } from '@/lib/providers';
import { asyncMapConcurrent } from '@/lib/batch';
import { checkRateLimit, getClientIp } from '@/lib/rate-limit';

const MAX_BATCH_COUNT = 20;
const MAX_TEXT_LENGTH = 5000;

export async function POST(request: NextRequest) {
  try {
    // Rate limiting
    const ip = getClientIp(request.headers);
    const rateLimit = checkRateLimit(ip);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { success: false, error: 'Rate limit exceeded. Please try again later.' },
        { status: 429, headers: { 'X-RateLimit-Remaining': String(rateLimit.remaining) } },
      );
    }

    // Body size guard
    const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
    if (contentLength > 2_000_000) {
      return NextResponse.json({ success: false, error: 'Request body too large.' }, { status: 413 });
    }

    const body = await request.json();
    const { texts, style = 'humanize', model, apiKey } = body;

    if (!model || !apiKey) {
      return NextResponse.json({ success: false, error: 'Missing required fields: model and apiKey' }, { status: 400 });
    }
    if (isCliOnlyProvider(model)) {
      return NextResponse.json({ success: false, error: `Provider "${model}" is a local CLI runner and is not available over the web API. Use the stealthhumanizer CLI.` }, { status: 400 });
    }

    if (!Array.isArray(texts) || texts.length === 0) {
      return NextResponse.json({ success: false, error: 'texts must be a non-empty array' }, { status: 400 });
    }

    if (texts.length > MAX_BATCH_COUNT) {
      return NextResponse.json({ success: false, error: `Batch exceeds maximum of ${MAX_BATCH_COUNT} items` }, { status: 400 });
    }

    const params = { temperature: 0.5, topP: 0.90 };
    const systemPrompt = getSystemPrompt(style);

    const results = await asyncMapConcurrent(
      texts,
      async (text: unknown, index: number) => {
        if (typeof text !== 'string' || text.trim().length === 0) {
          return { index, error: `Item at index ${index} must be a non-empty string`, input: String(text ?? ''), output: null };
        }
        if (text.length > MAX_TEXT_LENGTH) {
          return { index, error: `Item exceeds ${MAX_TEXT_LENGTH} character limit`, input: text, output: null };
        }
        try {
          const raw = await generateWithProvider(model, apiKey, systemPrompt, text.trim(), {
            temperature: params.temperature,
            topP: params.topP,
          });
          const humanized = postprocess(raw, { light: true });
          const detection = detectAI(humanized);
          return { index, input: text, output: humanized, finalScore: detection.score, error: null };
        } catch (err: unknown) {
          const message = sanitizeProviderErrorMessage(err instanceof Error ? err.message : '', [apiKey]) || 'Provider request failed';
          return { index, error: message, input: text, output: null };
        }
      },
      3,
    );

    const successCount = results.filter(r => r.error === null).length;
    return NextResponse.json({ success: true, data: { results, count: results.length, successCount } });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal error';
    return NextResponse.json({ success: false, error: process.env.NODE_ENV === 'development' ? message : 'Internal error' }, { status: 500 });
  }
}
