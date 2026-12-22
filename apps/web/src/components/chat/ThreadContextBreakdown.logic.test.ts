import { expect, it } from "vite-plus/test";

import { parseContextBreakdown, resolveContextUsage } from "./ThreadContextBreakdown.logic";

const file = parseContextBreakdown(
  JSON.stringify({
    version: 1,
    breakdown: {
      totalTokens: 52_000,
      maxTokens: 1_000_000,
      deferredToolTokens: 30_000,
      measuredAt: "2026-01-01T12:00:00.000Z",
      categories: {
        system: 3_000,
        tools: 24_000,
        memory: 5_000,
        skills: 10_000,
        subagents: 0,
        conversation: 10_000,
      },
    },
    subagentCount: 0,
    subagents: [],
  }),
);
const usage = (usedTokens: number, updatedAt: string) => ({
  usedTokens,
  maxTokens: 1_000_000,
  updatedAt,
});

it("adds growth since the measurement to the conversation", () => {
  const resolved = resolveContextUsage(usage(60_000, "2026-01-01T12:05:00.000Z"), file);
  expect(resolved.usedTokens).toBe(60_000);
  expect(resolved.categories?.conversation).toBe(18_000);
  expect(resolved.categories?.tools).toBe(24_000);
});

it("replaces a compaction's conversation-only total once measured, and shows no split before", () => {
  expect(resolveContextUsage(usage(14_000, "2026-01-01T11:59:00.000Z"), file).usedTokens).toBe(
    52_000,
  );
  expect(
    resolveContextUsage(usage(14_000, "2026-01-01T12:05:00.000Z"), file).categories,
  ).toBeNull();
});

it("falls back to T3's total when the file is missing, unreadable or another version", () => {
  for (const contents of [undefined, "", "{", JSON.stringify({ version: 2 })]) {
    const resolved = resolveContextUsage(
      usage(60_000, "2026-01-01T12:05:00.000Z"),
      parseContextBreakdown(contents),
    );
    expect(resolved).toMatchObject({ usedTokens: 60_000, categories: null });
  }
});
