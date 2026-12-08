import { z } from 'zod';

export const memoryOrigins = [
  'user_message',
  'assistant_report',
  'tool_output',
  'legacy_memory',
] as const;
export const compactionSections = [
  ['objective', 'Objective'],
  ['requirements', 'Requirements'],
  ['decisions', 'Decisions'],
  ['completed', 'Completed'],
  ['active', 'Active'],
  ['blocked', 'Blocked'],
  ['next', 'Next steps'],
  ['relevant_files', 'Relevant files'],
  ['pitfalls', 'Errors and pitfalls'],
  ['context', 'Important context'],
] as const;
export const compactionSectionSchema = z.enum(compactionSections.map(([key]) => key));
export const compactionEvidenceSchema = z
  .object({ origin: z.enum(memoryOrigins), quote: z.string().min(1).max(400) })
  .strict();
export const handoverEntrySchema = z
  .object({
    section: compactionSectionSchema,
    note: z.string().trim().min(1),
    evidence: z.array(compactionEvidenceSchema).min(1).max(4),
  })
  .strict();
export const compactionNotebookSchema = z.discriminatedUnion('version', [
  z
    .object({
      version: z.literal(1),
      entries: z.array(
        z.object({ origin: z.enum(memoryOrigins), note: z.string(), quote: z.string() }).strict(),
      ),
    })
    .strict(),
  z.object({ version: z.literal(2), entries: z.array(handoverEntrySchema) }).strict(),
  // New handovers retain the complete model response. Parsing is a display
  // concern, so unusual fields or citations cannot remove summary content.
  z.object({
    version: z.literal(3),
    text: z.string(),
    sourceOrigins: z.record(z.string(), z.enum(memoryOrigins)).default({}),
    notices: z.array(z.string()).default([]),
  }),
]);
export type CompactionNotebook = z.infer<typeof compactionNotebookSchema>;

export interface HandoverDisplayEntry {
  section: string;
  note: string;
  evidence: { origin: string; quote: string }[];
}

export function compactionResponse(text: string): unknown {
  const fence = text.trim().match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return JSON.parse(fence ? fence[1] : text);
}

/** All-or-nothing display parsing; the saved response always stays intact. */
export function handoverDisplay(
  text: string,
  origins: Record<string, string>,
): HandoverDisplayEntry[] | undefined {
  try {
    const value = compactionResponse(text);
    const entries = Array.isArray(value)
      ? value
      : value && typeof value === 'object' && 'entries' in value
        ? value.entries
        : undefined;
    if (!Array.isArray(entries) || !entries.length) return;
    const result: HandoverDisplayEntry[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry.note !== 'string' || !entry.note.trim()) return;
      const citations = entry.sources ?? [];
      if (!Array.isArray(citations)) return;
      const evidence: HandoverDisplayEntry['evidence'] = [];
      for (const citation of citations) {
        // A summarizer sometimes reuses the entry's `note` key one level down;
        // either spelling is a supporting excerpt.
        const quote =
          citation && typeof citation.quote === 'string'
            ? citation.quote
            : citation && typeof citation.note === 'string'
              ? citation.note
              : undefined;
        if (quote === undefined) return;
        const origin =
          typeof citation.sourceId === 'string' && Object.hasOwn(origins, citation.sourceId)
            ? origins[citation.sourceId]
            : 'legacy_memory';
        evidence.push({
          origin,
          quote,
        });
      }
      result.push({
        section:
          typeof entry.section === 'string' && entry.section.trim() ? entry.section : 'context',
        note: entry.note,
        evidence,
      });
    }
    return result;
  } catch {
    return;
  }
}

export function compactionResponseMarkdown(text: string): string {
  try {
    const json = JSON.stringify(compactionResponse(text), null, 2);
    // A long fence keeps any backticks inside the model output inside the block.
    const fence = '`'.repeat(
      Math.max(3, ...Array.from(json.matchAll(/`+/g), (match) => match[0].length + 1)),
    );
    return `${fence}json\n${json}\n${fence}`;
  } catch {
    return text;
  }
}
