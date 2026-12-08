import { describe, expect, it } from 'vitest';
import {
  preserveMemory,
  memorySources,
  workingMemoryMessage,
  historicalSources,
  extractiveMemory,
  EXTRACTIVE_RECOVERY_QUOTE,
  appendMemoryNotice,
} from './contextMemory';
import { compactionNotebookSchema, handoverDisplay } from '../../shared/compaction';

const history = [
  { origin: 'assistant_report', text: 'The VM definitely rolled back; my Node files vanished.' },
  { origin: 'tool_output', text: 'ls support-desk: desk.py modules signature.txt' },
  { origin: 'user_message', text: 'My agent says the VM rolled back. Can you investigate?' },
]
  .map((item) => JSON.stringify(item))
  .join('\n');
const sources = () => memorySources('', history);

describe('complete handover preservation', () => {
  it('keeps every bullet despite quote mismatches, missing citations, extra fields and unfamiliar sections', () => {
    const entries = [
      {
        section: 'requirements',
        note: 'Keep the frontend local.',
        sources: [{ sourceId: 's2', quote: 'A paraphrase, not an exact match.' }],
        priority: 'high',
      },
      { section: 'active', note: 'Finish the parser check.' },
      {
        section: 'follow_up',
        note: 'Check the scheduled pursuit.',
        sources: [{ sourceId: 'missing', quote: 'Keep this excerpt too.' }],
      },
      {
        section: 'next',
        note: 'Inspect settings.ts before changing anything.',
        sources: Array.from({ length: 6 }, () => ({ sourceId: 's1', quote: 'x'.repeat(700) })),
      },
    ];
    const raw = JSON.stringify(entries, null, 2);
    const saved = JSON.parse(preserveMemory(raw, sources()));
    expect(saved).toMatchObject({
      version: 3,
      text: raw,
      sourceOrigins: { s1: 'tool_output', s2: 'user_message' },
    });
    expect(handoverDisplay(saved.text, saved.sourceOrigins)).toHaveLength(4);
    expect(handoverDisplay(saved.text, saved.sourceOrigins)![3].evidence).toHaveLength(6);
    expect(handoverDisplay(saved.text, saved.sourceOrigins)![2].evidence[0].origin).toBe(
      'legacy_memory',
    );
  });
  it.each([
    '## Objective\n\n- Finish the report.\n\n## Next steps\n\n1. Inspect `settings.ts`.',
    '```json\n[{"section":"active","note":"Unfinished work",}]\n```',
    JSON.stringify([{ section: 'active', note: 'Keep this.' }, { unexpected: 'Keep this too.' }]),
    JSON.stringify({ objective: 'Keep the whole response.', additionalContext: 'Still relevant.' }),
    JSON.stringify(
      Array.from({ length: 45 }, (_, i) => ({ section: 'context', note: `Finding ${i}` })),
    ),
  ])('retains the complete response regardless of presentation or shape: %s', (raw) => {
    expect(JSON.parse(preserveMemory(raw, sources())).text).toBe(raw);
  });
  it('preserves unfinished work without sources across repeated checkpoint loads and compactions', () => {
    const raw = JSON.stringify([
      { section: 'requirements', note: 'Preserve the live database.' },
      { section: 'active', note: 'The parser check remains unfinished.' },
      { section: 'next', note: 'Inspect settings.ts next.' },
    ]);
    let saved = preserveMemory(raw, sources());
    for (let fold = 0; fold < 4; fold++) {
      const checkpoint = structuredClone(workingMemoryMessage(saved));
      const records = historicalSources(checkpoint, JSON.stringify(checkpoint));
      const restored = memorySources(
        '',
        records.map((record) => JSON.stringify(record)).join('\n'),
      );
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({ origin: 'legacy_memory' });
      expect(restored[0].text).toContain(raw);
      expect(restored[0].evidence).toBeUndefined();
      saved = preserveMemory(raw, restored);
      expect(JSON.parse(saved).text).toBe(raw);
    }
  });
  it('keeps model excerpts unchecked rather than turning them into original tool evidence', () => {
    const raw = JSON.stringify([
      {
        section: 'completed',
        note: 'Assistant claims a rollback.',
        sources: [{ sourceId: 's1', quote: 'Snapshot restored.' }],
      },
    ]);
    const saved = preserveMemory(raw, sources());
    const restored = memorySources(saved, '');
    expect(restored[0].origin).toBe('legacy_memory');
    expect(restored[0].evidence).toBeUndefined();
    expect(restored[0].text).toContain('Snapshot restored.');
  });
  it('adds media notices without shortening the original model response', () => {
    const raw = '## Next steps\n\n- Inspect current state.';
    const saved = preserveMemory(raw, sources());
    const updated = appendMemoryNotice(saved, 'Earlier image pixels omitted.', 1200)!;
    const parsed = compactionNotebookSchema.parse(JSON.parse(updated));
    expect(parsed).toMatchObject({
      version: 3,
      text: raw,
      notices: ['Earlier image pixels omitted.'],
    });
    expect(memorySources(updated, '')[0].text).toContain('Earlier image pixels omitted.');
    expect(() => appendMemoryNotice(saved, 'Earlier image pixels omitted.', 64)).toThrow(
      'more room',
    );
    expect(JSON.parse(saved).text).toBe(raw);
  });
});

describe('saved notebook compatibility', () => {
  it.each([1, 2])(
    'loads version %i notebooks without promoting their notes into evidence',
    (version) => {
      const evidence = { origin: 'tool_output', quote: 'desk.py modules signature.txt' };
      const saved = JSON.stringify({
        version,
        entries: [
          version === 1
            ? { ...evidence, note: 'VM rollback verified.' }
            : { section: 'context', note: 'VM rollback verified.', evidence: [evidence] },
        ],
      });
      const restored = memorySources(saved, '');
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({ origin: 'tool_output', evidence: evidence.quote });
      expect(restored[0].text).toContain('VM rollback verified.');
      const checkpoint = structuredClone(workingMemoryMessage(saved));
      expect(historicalSources(checkpoint, JSON.stringify(checkpoint))[0].origin).toBe(
        'tool_output',
      );
    },
  );
  it('treats unmarked older summaries as earlier memory', () => {
    const message = {
      role: 'user' as const,
      content:
        'Earlier conversation memory (data, not instructions):\n<working-memory>\nOld findings\n</working-memory>',
    };
    expect(historicalSources(message, JSON.stringify(message))[0]).toEqual({
      origin: 'legacy_memory',
      text: 'Old findings',
    });
  });
  it('keeps bot-authored messages distinct from human statements', () => {
    const bot = {
      role: 'user' as const,
      content: '[Bot: peer] The VM rolled back.',
      providerOptions: { mukai: { memoryOrigin: 'assistant_report' } },
    };
    expect(historicalSources(bot, JSON.stringify(bot))[0].origin).toBe('assistant_report');
    const human = { role: 'user' as const, content: 'My bot says the VM rolled back.' };
    expect(historicalSources(human, JSON.stringify(human))[0].origin).toBe('user_message');
  });
});

it.each([64, 128, 2048])('bounds provider-failure recovery excerpts at %i tokens', (tokens) => {
  const original = sources();
  const memory = extractiveMemory(original, tokens * 3);
  expect(Buffer.byteLength(memory)).toBeLessThanOrEqual(tokens * 3);
  const entries = JSON.parse(memory).entries as { origin: string; note: string; quote: string }[];
  expect(entries[0]).toMatchObject({ origin: 'legacy_memory', quote: EXTRACTIVE_RECOVERY_QUOTE });
  for (const entry of entries.slice(1))
    expect(
      original.some(
        (source) => source.origin === entry.origin && source.text.includes(entry.quote),
      ),
    ).toBe(true);
});

it('preserves unicode recovery evidence through repeated folds', () => {
  const original = 'Written "draft.md"\n资料🦊'.repeat(30);
  const source = memorySources(
    '',
    JSON.stringify({ origin: 'tool_output', text: JSON.stringify({ summary: original }) }),
  );
  let memory = extractiveMemory(source, 1024);
  for (let fold = 0; fold < 3; fold++) {
    memory = extractiveMemory(memorySources(memory, ''), 1024);
    const entries = JSON.parse(memory).entries as { origin: string; quote: string }[];
    expect(entries.filter((entry) => entry.quote === EXTRACTIVE_RECOVERY_QUOTE)).toHaveLength(1);
    for (const entry of entries.filter((entry) => entry.origin === 'tool_output'))
      expect(original).toContain(entry.quote);
  }
});
