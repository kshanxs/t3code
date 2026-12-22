import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  CONTEXT_CATEGORIES,
  parseContextBreakdown,
  resolveContextUsage,
  type ContextBreakdownFile,
  type ContextCategory,
  type ResolvedContextUsage,
} from "./ThreadContextBreakdown.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

/** The helper measures a few seconds after a turn's last report. */
const REFRESH_AFTER_USAGE_MS = 12_000;

const CATEGORY_COLOR: Record<ContextCategory, string> = {
  system: "bg-[#257de0] dark:bg-[#338ced]",
  tools: "bg-[#f47230] dark:bg-[#e76624]",
  memory: "bg-[#00b894] dark:bg-[#00a888]",
  skills: "bg-[#f2a600] dark:bg-[#d28e05]",
  subagents: "bg-[#ee7fac] dark:bg-[#e24d8b]",
  conversation: "bg-[#008a17] dark:bg-[#0aac23]",
};

const CATEGORY_LABEL: Record<ContextCategory, string> = {
  system: msg("System prompt"),
  tools: msg("Tool definitions"),
  memory: msg("Memory files"),
  skills: msg("Skills"),
  subagents: msg("Subagent definitions"),
  conversation: msg("Conversation"),
};

const TRACK_CLASS = "bg-muted-foreground/30 dark:bg-muted-foreground/20";

function percentOf(tokens: number, maxTokens: number) {
  return Math.min(100, (tokens / maxTokens) * 100);
}

function useContextBreakdownFile(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  usageUpdatedAt: string,
) {
  const query = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: "~", relativePath: `~/.t3-context/${threadId}.json`, allowMissing: true },
    }),
  );
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the helper writes the file outside T3, so nothing announces the change
  useEffect(() => {
    const wait = Date.parse(usageUpdatedAt) + REFRESH_AFTER_USAGE_MS - Date.now();
    if (!(wait > 0)) return;
    const timer = setTimeout(refresh, wait);
    return () => clearTimeout(timer);
  }, [refresh, usageUpdatedAt]);
  return { file: parseContextBreakdown(query.data?.contents), refresh };
}

/** The thread's context window. Hover shows what fills it; a click keeps the details open. */
export function ThreadContextBreakdown({
  environmentId,
  threadId,
  usage,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly usage: ContextWindowSnapshot;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { file, refresh } = useContextBreakdownFile(environmentId, threadId, usage.updatedAt);
  const resolved = resolveContextUsage(usage, file);
  const { usedTokens, categories } = resolved;
  const maxTokens =
    resolved.maxTokens !== null && resolved.maxTokens > 0 ? resolved.maxTokens : null;
  const percent = maxTokens === null ? null : Math.round(percentOf(usedTokens, maxTokens));
  const threshold = usage.autoCompactThreshold ?? null;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? percentOf(threshold, maxTokens)
      : null;
  const tone =
    percent === null || percent < 80
      ? "text-foreground/80"
      : percent >= 90
        ? "text-error-foreground"
        : "text-warning-foreground";
  const used = formatContextWindowTokens(usedTokens, locale);
  const value =
    maxTokens === null ? used : `${used} / ${formatContextWindowTokens(maxTokens, locale)}`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <Popover onOpenChange={(open) => open && refresh()}>
        <PopoverTrigger
          openOnHover
          delay={150}
          closeDelay={150}
          render={
            <button
              type="button"
              aria-label={
                percent === null
                  ? gt`Context: ${{ usedTokens: used }} tokens used`
                  : gt`Context: ${{ used: percent }}% used`
              }
              className="grid h-6 w-full cursor-pointer grid-cols-[auto_minmax(3rem,1fr)_auto] items-center gap-x-3 rounded-lg px-2.5 text-start text-xs outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
            />
          }
        >
          <span className="text-muted-foreground">
            {gt({ context: "context window row label" })`Context`}
          </span>
          {maxTokens === null ? (
            <span />
          ) : (
            <span className="relative h-1">
              <span className={cn("flex h-full gap-px overflow-hidden rounded-full", TRACK_CLASS)}>
                {categories === null ? (
                  <span
                    className="h-full rounded-full bg-muted-foreground"
                    style={{ width: `max(${percentOf(usedTokens, maxTokens)}%, 6px)` }}
                  />
                ) : (
                  CONTEXT_CATEGORIES.filter((category) => categories[category] > 0).map(
                    (category) => (
                      <span
                        key={category}
                        className={cn("h-full min-w-0.5 shrink-0", CATEGORY_COLOR[category])}
                        style={{ width: `${percentOf(categories[category], maxTokens)}%` }}
                      />
                    ),
                  )
                )}
              </span>
              {tick === null ? null : (
                <span
                  aria-hidden
                  className="absolute -top-[3px] h-2.5 w-px -translate-x-1/2 bg-foreground/75"
                  style={{ left: `${tick}%` }}
                />
              )}
            </span>
          )}
          <span className={cn("text-end font-medium whitespace-nowrap tabular-nums", tone)}>
            {value}
          </span>
        </PopoverTrigger>
        <PopoverPopup side="left" align="start" sideOffset={16} width="md" padding="compact">
          <ContextDetails usage={usage} resolved={resolved} maxTokens={maxTokens} file={file} />
        </PopoverPopup>
      </Popover>
    </ThreadDetailsSection>
  );
}

function ContextDetails({
  usage,
  resolved,
  maxTokens,
  file,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly resolved: ResolvedContextUsage;
  readonly maxTokens: number | null;
  readonly file: ContextBreakdownFile | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { usedTokens, categories, deferredToolTokens } = resolved;
  const threshold = usage.autoCompactThreshold ?? null;
  const tokens = (value: number) => formatContextWindowTokens(value, locale);
  const percent = (value: number) =>
    maxTokens === null
      ? ""
      : `${percentOf(value, maxTokens).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const shown =
    categories === null ? [] : CONTEXT_CATEGORIES.filter((category) => categories[category] > 0);
  const hiddenSubagents = file === null ? 0 : file.subagentCount - file.subagents.length;
  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-semibold">{gt`Context window`}</span>
        <span className="tabular-nums">
          {maxTokens === null
            ? tokens(usedTokens)
            : `${tokens(usedTokens)} / ${tokens(maxTokens)} · ${percent(usedTokens)}`}
        </span>
      </div>
      {categories === null ? (
        <p className="text-muted-foreground">{gt`No breakdown by category for this thread yet.`}</p>
      ) : (
        <>
          <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-sm" aria-hidden>
            {shown.map((category) => (
              <span
                key={category}
                className={cn("h-full min-w-0.5", CATEGORY_COLOR[category])}
                style={{ flexGrow: categories[category], flexBasis: 0 }}
              />
            ))}
          </div>
          <dl className="grid grid-cols-[auto_1fr_auto_3rem] items-center gap-x-2 gap-y-1">
            {shown.map((category) => (
              <ContextRow
                key={category}
                color={CATEGORY_COLOR[category]}
                label={m(CATEGORY_LABEL[category])}
                value={tokens(categories[category])}
                percent={percent(categories[category])}
              />
            ))}
            {maxTokens === null ? null : (
              <ContextRow
                color={TRACK_CLASS}
                label={gt({ context: "unused part of the context window" })`Free`}
                value={tokens(Math.max(0, maxTokens - usedTokens))}
                percent={percent(Math.max(0, maxTokens - usedTokens))}
              />
            )}
          </dl>
          <p className="text-muted-foreground">
            {gt`The split between categories is an estimate.`}
            {deferredToolTokens > 0
              ? ` ${gt`Another ${{ tokens: tokens(deferredToolTokens) }} of tools load only when needed.`}`
              : null}
          </p>
        </>
      )}
      {threshold !== null && threshold > 0 ? (
        <p className="text-muted-foreground">
          {formatContextWindowCompactionMessage(threshold, m, locale)}
        </p>
      ) : null}
      {file !== null && file.subagents.length > 0 ? (
        <section className="flex flex-col gap-1 border-t pt-2">
          <h3 className="font-semibold">{gt`Subagents, each with its own window`}</h3>
          <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
            {file.subagents.map((subagent) => (
              <li
                key={subagent.id}
                className="grid grid-cols-[minmax(0,1fr)_3.5rem_5.5rem] items-center gap-2"
              >
                <Tooltip>
                  <TooltipTrigger render={<span dir="auto" className="truncate" />}>
                    {subagent.title ?? gt`Subagent`}
                  </TooltipTrigger>
                  <TooltipPopup side="left">{subagent.title ?? gt`Subagent`}</TooltipPopup>
                </Tooltip>
                {subagent.usedTokens !== null && subagent.maxTokens ? (
                  <span className={cn("h-1 overflow-hidden rounded-full", TRACK_CLASS)}>
                    <span
                      className="block h-full min-w-0.5 rounded-full bg-muted-foreground"
                      style={{ width: `${percentOf(subagent.usedTokens, subagent.maxTokens)}%` }}
                    />
                  </span>
                ) : (
                  <span />
                )}
                <span className="text-end text-muted-foreground tabular-nums">
                  {subagent.usedTokens === null
                    ? gt({ context: "subagent token count" })`Not reported`
                    : subagent.maxTokens
                      ? `${tokens(subagent.usedTokens)} / ${tokens(subagent.maxTokens)}`
                      : tokens(subagent.usedTokens)}
                </span>
              </li>
            ))}
          </ul>
          {hiddenSubagents > 0 ? (
            <p className="text-muted-foreground">
              {gt`${{ count: hiddenSubagents }} older not shown`}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function ContextRow({
  color,
  label,
  value,
  percent,
}: {
  readonly color: string;
  readonly label: string;
  readonly value: string;
  readonly percent: string;
}) {
  return (
    <div className="contents">
      <span aria-hidden className={cn("size-2.5 rounded-xs", color)} />
      <dt>{label}</dt>
      <dd className="text-end tabular-nums">{value}</dd>
      <dd className="text-end text-muted-foreground tabular-nums">{percent}</dd>
    </div>
  );
}
