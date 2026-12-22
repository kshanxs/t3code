import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const CONTEXT_CATEGORIES = [
  "system",
  "tools",
  "memory",
  "skills",
  "subagents",
  "conversation",
] as const;
export type ContextCategory = (typeof CONTEXT_CATEGORIES)[number];

const ContextBreakdownFile = Schema.Struct({
  version: Schema.Literal(1),
  breakdown: Schema.NullOr(
    Schema.Struct({
      totalTokens: Schema.Number,
      maxTokens: Schema.NullOr(Schema.Number),
      deferredToolTokens: Schema.Number,
      measuredAt: Schema.String,
      categories: Schema.Struct({
        system: Schema.Number,
        tools: Schema.Number,
        memory: Schema.Number,
        skills: Schema.Number,
        subagents: Schema.Number,
        conversation: Schema.Number,
      }),
    }),
  ),
  subagentCount: Schema.Number,
  subagents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.NullOr(Schema.String),
      usedTokens: Schema.NullOr(Schema.Number),
      maxTokens: Schema.NullOr(Schema.Number),
    }),
  ),
});
export type ContextBreakdownFile = typeof ContextBreakdownFile.Type;

const decodeFile = Schema.decodeUnknownOption(fromLenientJson(ContextBreakdownFile));

export function parseContextBreakdown(contents: string | null | undefined) {
  return contents ? Option.getOrNull(decodeFile(contents)) : null;
}

export interface ResolvedContextUsage {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly deferredToolTokens: number;
  readonly categories: Readonly<Record<ContextCategory, number>> | null;
}

/**
 * The fixed parts rarely change mid-turn, so a live total newer than the measurement moves only the
 * conversation. After a compaction T3 reports the conversation alone, which can be smaller than the
 * fixed parts; there is no split to show until the next measurement.
 */
export function resolveContextUsage(
  usage: Pick<ContextWindowSnapshot, "usedTokens" | "maxTokens" | "updatedAt">,
  file: ContextBreakdownFile | null,
): ResolvedContextUsage {
  const measured = file?.breakdown ?? null;
  const maxTokens = usage.maxTokens ?? measured?.maxTokens ?? null;
  if (measured === null) {
    return { usedTokens: usage.usedTokens, maxTokens, deferredToolTokens: 0, categories: null };
  }
  const { deferredToolTokens } = measured;
  if (Date.parse(measured.measuredAt) >= Date.parse(usage.updatedAt)) {
    return {
      usedTokens: measured.totalTokens,
      maxTokens,
      deferredToolTokens,
      categories: measured.categories,
    };
  }
  const fixed = measured.totalTokens - measured.categories.conversation;
  const conversation = usage.usedTokens - fixed;
  return {
    usedTokens: usage.usedTokens,
    maxTokens,
    deferredToolTokens,
    categories: conversation >= 0 ? { ...measured.categories, conversation } : null,
  };
}
