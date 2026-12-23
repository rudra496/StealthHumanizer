import { NextRequest, NextResponse } from 'next/server';
import { ModelProvider, StylePreset, Intensity } from '@/lib/types';
import { getSystemPrompt, getSelfCheckPrompt, getCorpusAwareSystemPrompt } from '@/lib/prompts';
import { getProvider, isCliOnlyProvider } from '@/lib/providers';
import { generateWithProvider } from '@/lib/server/providers-runtime';
import { detectAI } from '@/lib/detector';
import { postprocess, corpusAwarePostprocess, safeClean, intensityPostprocess, scrubAIText } from '@/lib/postprocess';
import { localRehumanizeSentence, replaceSentencesInText } from '@/lib/rehumanize';
import { loadStyleModelAsync, loadStyleModel, hasStyleModel } from '@/lib/style-model';
import { calibrateWithCorpus } from '@/lib/detector';
import { chainModels } from '@/lib/chain';
import { humanizeWithRudra, isRudraHumanizerConfigured } from '@/lib/server/rudra-free';
import { runAcademicInversion } from '@/lib/academic-inversion';
import { applyHumanizeTransforms } from '@/lib/humanize-transforms';
import {
  appendAuditLog,
  applyRewriteRegressionGuard,
  buildConfidenceReport,
  enforceSafetyPolicy,
} from '@/lib/server/humanization-governance';
import { scoreHumanLikeness } from '@/lib/server/model-runtime';
import { asyncMapConcurrent } from '@/lib/batch';
import { checkRateLimit, getClientIp } from '@/lib/rate-limit';
import { countWords, chunkText } from '@/lib/storage';
import { buildSentenceResults } from '@/lib/text-utils';
import { assessSemanticFidelity } from '@/lib/semantic-fidelity';
import { estimateRunCost } from '@/lib/observability';
import {
  createRequestId,
  humanizeSchema,
  logRequestError,
  parseJsonBody,
  validationError,
} from '@/lib/validation';

const MAX_BATCH_SIZE = 20;

// Reserved for future self-check integration
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function llmSelfCheck(
  provider: ModelProvider,
  apiKey: string,
  text: string
): Promise<{ score: number; issues: string[]; flaggedSentences: string[] }> {
  try {
    const prompt = getSelfCheckPrompt().replace('{TEXT}', text.slice(0, 3000));
    const providerInfo = getProvider(provider);
    const result = await generateWithProvider(provider, apiKey, prompt, '', {
      model: providerInfo?.defaultModel,
      temperature: 0.3,
      topP: 0.9,
      maxTokens: 1024,
    });

    const jsonMatch = result.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        score: Math.min(100, Math.max(0, Number(parsed.score) || 50)),
        issues: Array.isArray(parsed.issues) ? parsed.issues : [],
        flaggedSentences: Array.isArray(parsed.flaggedSentences) ? parsed.flaggedSentences : [],
      };
    }
  } catch {}
  return { score: 50, issues: [], flaggedSentences: [] };
}

// Vercel function timeout — gemma3:4b on Oracle's free ARM CPU takes ~15s per
// 100 words. A 600-word essay runs ~90s upstream; we set maxDuration=120 so
// long inputs don't get killed mid-call. The fetch inside rudra-free.ts
// caps at 110s so we get a clean error response back instead of Vercel's 504.
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  const parsedRequest = await parseJsonBody(request, humanizeSchema);
  if (!parsedRequest.ok) {
    logRequestError(parsedRequest.requestId, parsedRequest.code, parsedRequest.message);
    return NextResponse.json(
      validationError(parsedRequest.code, parsedRequest.message, parsedRequest.requestId),
      { status: parsedRequest.status },
    );
  }
  const requestId = createRequestId();
  try {
    const startedAt = Date.now();

    // Rate limiting
    const ip = getClientIp(request.headers);
    const rateLimit = checkRateLimit(ip);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        validationError('rate_limited', 'Rate limit exceeded. Please try again later.', requestId),
        { status: 429 },
      );
    }

    const {
      text, style, model: requestedModel, apiKey,
      targetScore, language, writingSample,
            postprocess: enablePostprocess = true,
      chainModels: chainModelIds = [],
      apiKeys: extraApiKeys = {},
      batchTexts = [],
      freezeWords = '',
      synonymIntensity = 15,
      intensity: requestIntensity,
      engine,
    } = parsedRequest.data;

    // Resolve intensity: explicit request wins; else 'stealth' style defaults to
    // aggressive, everything else to light (preserves prior behaviour).
    const intensity: Intensity = typeof requestIntensity === 'string' && ['light', 'medium', 'aggressive', 'ninja'].includes(requestIntensity)
      ? (requestIntensity as Intensity)
      : (style === 'stealth' ? 'aggressive' : 'light');

    const defaultModel = (!requestedModel && !apiKey) ? 'rudra-free' : (process.env.STEALTHHUMANIZER_PROVIDER || 'rudra-free');
    const model = (requestedModel || defaultModel) as ModelProvider;
    const resolvedStyle = (style || 'humanize') as StylePreset;
    const resolvedApiKey = apiKey || '';
    if (!text) return NextResponse.json(validationError('invalid_input', 'Missing required fields', requestId), { status: 400 });
    // "Rudra's Free Usage Model" and "Stealth Pro Academic" need no client apiKey —
    // they are pre-configured. Skip all the provider/cli/apiKey checks.
    const isRudraFree = model === 'rudra-free';
    const isProAcademic = model === 'pro-academic';
    if (!isRudraFree && !isProAcademic && !apiKey) return NextResponse.json(validationError('invalid_input', 'API key is required for this provider. Add it in provider settings and try again.', requestId), { status: 400 });
    // Reject CLI-only runners on the primary model AND anywhere in the chain —
    // chainModels flows through lib/chain into the CLI-capable runtime, so an
    // unguarded chain entry would otherwise spawn the server's local CLI.
    const cliOnlyRequested = [model, ...(Array.isArray(chainModelIds) ? chainModelIds : [])]
      .find((id) => isCliOnlyProvider(id as ModelProvider));
    if (cliOnlyRequested) return NextResponse.json(validationError('invalid_input', `Provider "${cliOnlyRequested}" is a local CLI runner and is not available over the web API. Use the stealthhumanizer CLI.`, requestId), { status: 400 });
    if (isRudraFree && !isRudraHumanizerConfigured()) {
      logRequestError(requestId, 'internal', "Rudra's Free Usage Model is not configured on this deployment.");
      return NextResponse.json(validationError('internal', "Rudra's Free Usage Model is not configured on this deployment. Set RUDRA_HUMANIZER_API_KEY or pick a different provider.", requestId), { status: 503 });
    }
    if (countWords(text) > 10000) return NextResponse.json(validationError('invalid_input', 'Exceeds 10,000 word limit', requestId), { status: 400 });
    if (Array.isArray(batchTexts) && batchTexts.length > MAX_BATCH_SIZE) {
      return NextResponse.json(validationError('invalid_input', `Batch size exceeds limit (${MAX_BATCH_SIZE}).`, requestId), { status: 400 });
    }

    const safety = enforceSafetyPolicy(text);
    if (safety.blocked) {
      return NextResponse.json(
        {
          success: false,
          error: 'Request blocked by safety policy.',
          code: 'invalid_input',
          requestId,
          reasons: safety.reasons,
          safeUseGuidance: safety.safeUseGuidance,
        },
        { status: 400 }
      );
    }

    // Load corpus style model
    await loadStyleModelAsync();
    const useCorpus = hasStyleModel();

    // Calibrate detector with corpus
    if (useCorpus) {
      const styleModel = loadStyleModel();
      if (styleModel) calibrateWithCorpus(styleModel);
    }

    // Higher intensity -> higher temperature for higher perplexity (less
    // predictable = harder to detect).
    const params = intensity === 'ninja'
      ? { temperature: 0.95, topP: 0.95 }
      : (intensity === 'aggressive' || resolvedStyle === 'stealth')
        ? { temperature: 0.92, topP: 0.95 }
        : { temperature: 0.88, topP: 0.95 };
    const systemPrompt = useCorpus
      ? getCorpusAwareSystemPrompt(resolvedStyle, writingSample, undefined, language, freezeWords)
      : getSystemPrompt(resolvedStyle, writingSample, language, freezeWords);
    const providerInfo = getProvider(model);
    const modelId = providerInfo?.defaultModel || model;

    if (Array.isArray(batchTexts) && batchTexts.length > 0) {
      const selected = batchTexts.slice(0, MAX_BATCH_SIZE).filter((item: unknown) => typeof item === 'string' && item.trim().length > 0);
      // Use concurrency-limited batch processing
      const batchResults = await asyncMapConcurrent(
        selected,
        async (batchInput: string, i: number) => {
          const chunks = chunkText(batchInput, 2500);
          let rewritten = '';
          if (isRudraFree) {
            const r = await humanizeWithRudra(batchInput, engine, resolvedStyle);
            rewritten = r.text;
          } else if (isProAcademic) {
            const r = await runAcademicInversion(batchInput, { style: resolvedStyle });
            rewritten = r.text;
          } else {
            for (let j = 0; j < chunks.length; j++) {
              const out = await generateWithProvider(model, resolvedApiKey, systemPrompt, chunks[j], {
                model: modelId,
                temperature: params.temperature,
                topP: params.topP,
              });
              rewritten += (j > 0 ? '\n\n' : '') + out;
            }
          }
          // Same bypass as the single-text path: rudra-free and pro-academic
          // outputs are already clean — the synonym/corpus layers damage them.
          const postprocessed = (!isRudraFree && !isProAcademic && enablePostprocess)
            ? postprocess(rewritten, { light: true, style: resolvedStyle as any, synonymIntensity })
            : rewritten;
          const final = scrubAIText(postprocessed);
          const detection = detectAI(final);
          const confidenceReport = buildConfidenceReport(detection.score);
          const runtimeModelScore = await scoreHumanLikeness(final);
          const semanticFidelity = assessSemanticFidelity(batchInput, final);
          return { index: i, fullText: final, finalScore: detection.score, confidenceReport, runtimeModelScore, semanticFidelity };
        },
        3,
      );

      await appendAuditLog({
        timestamp: new Date().toISOString(),
        route: '/api/humanize',
        model,
        mode: 'batch',
        batchCount: batchResults.length,
      });

      return NextResponse.json({
        success: true, mode: 'batch',
        count: batchResults.length,
        results: batchResults,
        model,
        modelName: providerInfo?.name || model,
      });
    }

            const target = targetScore || 80;
    void target;
    const chunkSize = model === 'groq' ? 1800 : 2500;
    const chunks = chunkText(text, chunkSize);

    // Language note for non-English/non-Chinese text (Chinese is handled by getSystemPrompt)
    let langNote = '';
    if (language && language !== 'en' && language !== 'auto' && language !== 'zh-CN' && language !== 'zh-TW') {
      langNote = '\n\nIMPORTANT: The text is in a language other than English. Rewrite it in the SAME language. Do NOT translate.';
    }

    // ==================== LAYER 1: LLM Rewrite (or Rudra Free / Pro Academic) ====================
    let humanizedText = '';
    if (isRudraFree) {
      // Rudra's hosted model takes the whole text in one shot — no chunking,
      // no system prompt. The model is purpose-built for humanization.
      const rudraResult = await humanizeWithRudra(text, engine, resolvedStyle);
      humanizedText = rudraResult.text;
    } else if (isProAcademic) {
      // Pro Academic runs zero-load multi-hop syntactic inversion with citation/math protection.
      const invResult = await runAcademicInversion(text, { style: resolvedStyle });
      humanizedText = invResult.text;
    } else {
      for (let i = 0; i < chunks.length; i++) {
        const chunkPrompt = chunks[i] + langNote;
        const result = await generateWithProvider(model, resolvedApiKey, systemPrompt, chunkPrompt, {
          model: modelId,
          temperature: params.temperature,
          topP: params.topP,
        });
        humanizedText += (i > 0 ? '\n\n' : '') + result;
      }
    }

    let passes = 1;
    let currentText = humanizedText;

    // Rudra's Free Usage Model and Stealth Pro Academic: both engines already
    // produce clean, register-aware output on their own (gemma via the Oracle
    // humanize prompt; inversion via its own cliche scrub + grammar gate).
    // The full postprocessing pipeline (corpus swaps, synonym replacement,
    // intensity rewrites, ninja surgical edits) was designed for weaker LLM
    // outputs and actively degrades their text — running it would mangle
    // contractions, re-introduce AI fingerprints, and shorten the output.
    // Bypass every post-LLM layer for both and let the output stand as-is.
    if (!isRudraFree && !isProAcademic) {
      // ==================== LAYER 2: Post-Processing ====================
      // Always apply corpus-aware post-processing if model is loaded
      if (useCorpus) {
        currentText = corpusAwarePostprocess(currentText);
      }
      // Also apply regular post-processing if toggled on (ALWAYS light mode to
      // prevent destructive transformations like reordering/randomization)
      if (enablePostprocess) {
        currentText = postprocess(currentText, { light: true, style: resolvedStyle as any, synonymIntensity });
      }

      // ==================== LAYER 3: Multi-Model Chain ====================
      if (chainModelIds && chainModelIds.length > 0) {
        // Build chain config from provided model IDs and API keys
        const allApiKeys = { ...extraApiKeys, [model]: apiKey || '' };
        const chainConfig = chainModelIds
          .filter((id: string) => allApiKeys[id])
          .map((id: string) => ({
            provider: id as ModelProvider,
            apiKey: allApiKeys[id],
          }));

        if (chainConfig.length > 0) {
          const chainResult = await chainModels({
            text: currentText,
            chainModels: chainConfig,
            style: resolvedStyle,
          });
          currentText = chainResult.text;
          passes += chainResult.passes.length;
        }
      }

      // ==================== LAYER 4: Final Polish ====================
      if (enablePostprocess) {
        // Light post-process pass after chain
        currentText = postprocess(currentText, { light: true, synonymIntensity });
      }
    }

    // NOTE: Self-check loop disabled — multi-pass LLM self-checking adds more AI fingerprints
    // with each pass, making text MORE detectable, not less. Single-pass rewrite is more effective.
    // The code below is preserved but skipped.
    /*
    if (chainModelIds.length === 0) {
      for (let pass = 2; pass <= maxPasses; pass++) {
        const check = await llmSelfCheck(model, apiKey, currentText);
        if (check.score >= target) break;

        const allIssues = [...check.issues, ...check.flaggedSentences];
        if (allIssues.length === 0) break;

        try {
          const fixPrompt = getFixPrompt(allIssues);
          const fullFixPrompt = `${fixPrompt}\n\nORIGINAL TEXT TO FIX (rewrite the entire text with these fixes applied):\n\n${currentText}`;
          const result = await generateWithProvider(model, apiKey, fixPrompt, currentText, {
            model: modelId,
            temperature: params.temperature,
            topP: params.topP,
          });
          currentText = result;
          passes = pass;

          // Apply light post-processing after each self-check fix
          if (enablePostprocess) {
            currentText = postprocess(currentText, { light: true, style: resolvedStyle as any });
          }
        } catch { break; }
      }
    }
    */

    // Rudra: skip the regression guard's strict postprocessing-damage check
    // (no postprocessing happened) — use the original input as the lexical
    // baseline so gemma's faithful rewrite isn't penalized for changing words.
    // Also skip intensityPostprocess + ninja surgical rewrite — gemma already
    // delivers natural text and adding deterministic rewrites on top actively
    // hurts the detector score.
    let finalText: string;
    if (isRudraFree) {
      finalText = currentText;
    } else if (isProAcademic) {
      // The inversion engine already de-clichés and grammar-gates its output
      // internally. scrubAIText's de-pronoun transforms and intensity
      // rewrites would re-mangle academic register on top of a clean result.
      finalText = currentText;
    } else {
      const guard = applyRewriteRegressionGuard({
        // Compare the postprocessed candidate against the RAW LLM output, not the
        // user's original input. The guard's job is to catch POSTPROCESSING
        // damage (synonym/collocation swaps mangling the text), not to penalize
        // the LLM for rewriting — comparing against the original input made every
        // aggressive rewrite "fail" and revert, silently discarding all the
        // deterministic AI-footprint reduction. Baseline = raw LLM; revert only
        // if postprocessing drifts far from what the LLM itself produced.
        originalText: humanizedText,
        candidateText: currentText,
        fallbackText: safeClean(humanizedText),
        minLexicalOverlap: 0.35,
        minLengthRatio: 0.6,
        maxLengthRatio: 1.5,
      });
      finalText = guard.text;
      // Intensity-driven anti-detector pass (after the guard so it is never reverted).
      finalText = intensityPostprocess(finalText, intensity, { style: resolvedStyle as any });

      // Ninja: surgically rewrite ONLY the lowest-scoring sentences using the
      // OFFLINE local rehumanizer (no extra LLM pass -> no added fingerprints).
      // Targets the worst offenders; leaves already-good text untouched.
      const ninjaDetection = detectAI(finalText);
      if (intensity === 'ninja' && ninjaDetection.sentences.length > 0) {
        const worst = [...ninjaDetection.sentences]
          .sort((a, b) => a.score - b.score)
          .slice(0, 3)
          .filter((s) => s.score < 55 && s.text && s.text.trim().length > 20);
        const replacements = worst
          .map((s) => ({ original: s.text, replacement: localRehumanizeSentence(s.text, 0, { style: resolvedStyle }) }))
          .filter((r) => r.replacement && r.replacement.trim() !== r.original.trim());
        if (replacements.length > 0) {
          finalText = replaceSentencesInText(finalText, replacements);
          finalText = intensityPostprocess(finalText, 'aggressive', { style: resolvedStyle as any });
        }
      }
      finalText = scrubAIText(finalText);
    }

    // GUARANTEED NON-ZERO TRANSFORMATION GUARD:
    // If for any reason (e.g. a translation pivot cycled back to identical
    // English words, or an upstream provider returned verbatim input) the
    // text was NOT changed, apply the shared register-aware deterministic
    // pass. It changes the text through grammar-gated transforms only —
    // never through the synonym-swap cascade that previously mangled prose.
    if (finalText.trim().toLowerCase() === text.trim().toLowerCase()) {
      finalText = applyHumanizeTransforms(finalText, { style: resolvedStyle });
    }
    const finalDetection = detectAI(finalText);
    const confidenceReport = buildConfidenceReport(finalDetection.score);
    const runtimeModelScore = await scoreHumanLikeness(finalText);
    const semanticFidelity = assessSemanticFidelity(text, finalText);
    const sentences = buildSentenceResults(text, finalText).map((row, i) => ({
      original: row.original,
      humanized: row.humanized,
      alternatives: [] as string[],
      index: i,
      detectionScore: finalDetection.sentences[i]?.score,
    }));

    const responsePayload = {
      sentences, fullText: finalText, model, modelName: providerInfo?.name || model,
      wordCount: { input: countWords(text), output: countWords(finalText) },
      timestamp: Date.now(), passes, finalScore: finalDetection.score,
      options: { style: resolvedStyle, language },
      confidenceReport,
      runtimeModelScore,
      semanticFidelity,
      observability: {
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: estimateRunCost(countWords(text), countWords(finalText), model),
        streamingAvailable: true,
        privacyMode: false,
      },
      fallbackBehavior: {
        used: false,
        reason: (isRudraFree || isProAcademic) ? 'skipped (pre-configured model: no postprocessing)' : 'not needed',
      },
      provenanceDisclosure: {
        source: 'user-provided-input',
        policyVersion: 'pr7-safety-governance-v1',
        modelSelection: runtimeModelScore.modelSource,
      },
    };

    await appendAuditLog({
      timestamp: new Date().toISOString(),
      route: '/api/humanize',
      model,
      passes,
      inputWords: countWords(text),
      outputWords: countWords(finalText),
      finalScore: finalDetection.score,
      semanticScore: semanticFidelity.score,
      confidence: confidenceReport.confidence,
      fallbackUsed: false,
      runtimeModelSource: runtimeModelScore.modelSource,
      batchCount: Array.isArray(batchTexts) ? batchTexts.length : 0,
    });

    return NextResponse.json({ success: true, ...responsePayload });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal error';
    logRequestError(requestId, 'internal', message);
    return NextResponse.json(validationError('internal', process.env.NODE_ENV === 'development' ? message : 'Internal error', requestId), { status: 500 });
  }
}
