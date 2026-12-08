import { afterEach, expect, it, vi } from 'vitest';
import { generateText } from 'ai';
import type { ProviderService } from './providerService';
import { contextSummarizer } from './contextSummary';
import { AIConcurrency } from './aiConcurrency';
vi.mock('ai', async (original) => ({
  ...(await original<typeof import('ai')>()),
  generateText: vi.fn(),
}));
const generate = vi.mocked(generateText);
const item = (sourceId: string, note: string, quote: string) => ({
  section: 'context',
  note,
  sources: [{ sourceId, quote }],
});
const config = {
  ai: new AIConcurrency(),
  aiContext: {},
  provider: { kind: 'compatible' },
  modelId: 'fixture',
  model: {},
  contextWindow: 16384,
  maxOutputTokens: 2048,
} as unknown as ReturnType<ProviderService['resolve']>;
function result(text: string) {
  return { text, finishReason: 'stop', usage: { totalTokens: 10 } } as Awaited<
    ReturnType<typeof generateText>
  >;
}
const input = `<previous-summary>\n\n</previous-summary>\n<historical-data>\n${JSON.stringify({ origin: 'assistant_report', text: 'Possible VM rollback; unverified.' })}\n</historical-data>`;
afterEach(() => vi.restoreAllMocks());
it('keeps the full handover when quotes differ, sources are missing and extra fields are present', async () => {
  generate.mockReset();
  const raw = JSON.stringify([
    {
      section: 'requirements',
      note: 'Preserve the database.',
      sources: [{ sourceId: 's0', quote: 'Paraphrased excerpt.' }],
      priority: 'high',
    },
    {
      section: 'active',
      note: 'Inspect the parser.',
      sources: [{ sourceId: 'missing', quote: 'Unmatched citation.' }],
    },
    { section: 'next', note: 'Report findings.', extra: 'Keep this field too.' },
  ]);
  generate.mockResolvedValue(result(raw));
  const recovered = vi.fn();
  const text = await contextSummarizer(
    config,
    new AbortController().signal,
    () => {},
    recovered,
  )(input, 2048);
  expect(JSON.parse(text)).toMatchObject({
    version: 3,
    text: raw,
    sourceOrigins: { s0: 'assistant_report' },
  });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(recovered).not.toHaveBeenCalled();
  const request = generate.mock.calls[0][0];
  expect(request.tools).toBeUndefined();
  expect(request.system).toContain('Sources are optional');
  expect(request.system).not.toContain('exact nonempty substring');
  for (const rule of [
    'Organize by task state',
    'Preserve unresolved requests',
    'Newer explicit corrections',
    'not user approval',
    'last observed',
  ])
    expect(request.system).toContain(rule);
});
it.each([
  '## Objective\n\n- Finish the report.\n\n## Next steps\n\n1. Inspect `settings.ts`.',
  '```json\n[{"section":"active","note":"Keep all of this",}]\n```',
  JSON.stringify([{ section: 'active', note: 'Keep this.' }, { unexpected: 'And this.' }]),
  '[{"sourceId":"s0","note":"Old format still contains useful text","quote":"Paraphrased"}]',
])('preserves readable output without format retries: %s', async (raw) => {
  generate.mockReset();
  generate.mockResolvedValue(result(raw));
  const text = await contextSummarizer(config, new AbortController().signal, () => {})(input, 2048);
  expect(JSON.parse(text).text).toBe(raw);
  expect(generate).toHaveBeenCalledTimes(1);
});
it('keeps handover instructions within the configured generation cap on large windows', async () => {
  generate.mockReset();
  generate.mockResolvedValue(
    result(JSON.stringify([item('s0', 'Unverified report.', 'Possible rollback')])),
  );
  await contextSummarizer(
    { ...config, contextWindow: 256000, maxOutputTokens: 1024 },
    new AbortController().signal,
    () => {},
  )(input, 8192);
  expect(generate.mock.calls[0][0].system).toContain('under 819 tokens');
  expect(generate.mock.calls[0][0].maxOutputTokens).toBe(1024);
});
it('retries a truncated generation and saves only the complete retry', async () => {
  generate.mockReset();
  generate.mockResolvedValueOnce({ ...result('Incomplete handover'), finishReason: 'length' });
  generate.mockResolvedValueOnce(result('## Next steps\n\n- Continue the investigation.'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const text = await contextSummarizer(config, new AbortController().signal, () => {})(input, 1024);
  expect(JSON.parse(text).text).toBe('## Next steps\n\n- Continue the investigation.');
  expect(generate).toHaveBeenCalledTimes(2);
});
it.each(['', JSON.stringify([item('s0', 'Too big '.repeat(100), 'Possible VM rollback')])])(
  'falls back within a small budget for unusable output: %s',
  async (raw) => {
    generate.mockReset();
    generate.mockResolvedValue(result(raw));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovery = vi.fn();
    const text = await contextSummarizer(
      config,
      new AbortController().signal,
      () => {},
      recovery,
    )(input, 64);
    expect(JSON.parse(text).version).toBe(1);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 3);
    expect(recovery).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'source_excerpts', attempts: 3 }),
    );
  },
);
it('recovers from summary provider errors without logging raw provider data', async () => {
  generate.mockReset();
  generate.mockRejectedValue(new Error('private-provider-key'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const recovery = vi.fn();
  const text = await contextSummarizer(
    config,
    new AbortController().signal,
    () => {},
    recovery,
  )(input, 1024);
  expect(text).toContain('Possible VM rollback; unverified.');
  expect(generate).toHaveBeenCalledTimes(1);
  expect(recovery).toHaveBeenCalledWith(expect.objectContaining({ reason: 'provider_error' }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private-provider-key');
});
it('recovers without a provider request when only extractive compression fits', async () => {
  generate.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const recovery = vi.fn();
  const text = await contextSummarizer(
    { ...config, contextWindow: 1024 },
    new AbortController().signal,
    () => {},
    recovery,
  )(input, 64);
  expect(JSON.parse(text).version).toBe(1);
  expect(generate).not.toHaveBeenCalled();
  expect(recovery).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'generation_headroom', attempts: 0 }),
  );
});
it.each(['success', 'failure'])(
  'does not recover over cancellation during a summary %s',
  async (outcome) => {
    generate.mockReset();
    const controller = new AbortController();
    generate.mockImplementationOnce(async () => {
      controller.abort(new Error('User stopped'));
      if (outcome === 'failure') throw new Error('Cancelled transport');
      return result('[]');
    });
    const recovery = vi.fn();
    await expect(
      contextSummarizer(config, controller.signal, () => {}, recovery)(input, 1024),
    ).rejects.toThrow('User stopped');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(recovery).not.toHaveBeenCalled();
  },
);
