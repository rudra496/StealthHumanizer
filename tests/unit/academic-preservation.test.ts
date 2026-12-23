import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  maskAcademicConstructs,
  runAcademicInversion,
  unmaskAcademicConstructs,
} from '../../lib/academic-inversion';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('academic construct preservation', () => {
  it('masks and restores inline/display math, citations, URLs, and DOIs', () => {
    const text = 'See [1, 2] and (Smith et al., 2024): $x^2 + y$, $$\nE = mc^2\n$$, \\(z\\), \\[a+b\\], https://example.com/utilize-data, and 10.1000/utilize-data.';
    const { maskedText, tokenMap } = maskAcademicConstructs(text);

    expect([...tokenMap.values()]).toContain('$x^2 + y$');
    expect([...tokenMap.values()]).toContain('$$\nE = mc^2\n$$');
    expect([...tokenMap.values()]).toContain('\\(z\\)');
    expect([...tokenMap.values()]).toContain('\\[a+b\\]');
    expect([...tokenMap.values()]).toContain('[1, 2]');
    expect([...tokenMap.values()].some((value) => value.startsWith('https://example.com/utilize-data'))).toBe(true);
    expect([...tokenMap.values()].some((value) => value.startsWith('10.1000/utilize-data'))).toBe(true);
    expect(unmaskAcademicConstructs(maskedText, tokenMap)).toBe(text);
  });

  it('keeps prices with a range from being treated as inline math', () => {
    const text = 'The price ranges from $5 to $10.';
    const { maskedText, tokenMap } = maskAcademicConstructs(text);

    expect(tokenMap.size).toBe(0);
    expect(maskedText).toBe(text);
  });

  it('restores citations and math without adding spaces around punctuation', () => {
    const text = '(see [1]) and "quoted [2]"; $x$-based.';
    const { maskedText, tokenMap } = maskAcademicConstructs(text);

    expect(unmaskAcademicConstructs(maskedText, tokenMap)).toBe(text);
  });

  it('rejects a translation pivot that drops a digit-free math token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify([[['The model gives a result.']]]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));

    const result = await runAcademicInversion('This function uses $x+y$ in the model.');

    expect(result.text).toContain('$x+y$');
  });

  it('preserves APA/IEEE references, percentages, acronyms, and Bangla on deterministic fallback', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const text = 'WHO and FDA reported 95.5% in 2024 (Smith & Jones, 2024) [3]. বাংলা remains readable.';

    const result = await runAcademicInversion(text);

    expect(result.text).toContain('(Smith & Jones, 2024)');
    expect(result.text).toContain('[3]');
    expect(result.text).toContain('95.5%');
    expect(result.text).toContain('WHO');
    expect(result.text).toContain('FDA');
    expect(result.text).toContain('বাংলা');
  });
});