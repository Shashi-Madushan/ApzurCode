/**
 * Single source of truth for all runtime limits, timeouts, and thresholds.
 * Any value here can be edited directly or overridden per-user in ~/.apzur/settings.json
 * or per-project in .apzur/settings.json under the "limits" key.
 */
export interface LimitsConfig {
  agent: {
    /** Max LLM + tool steps in a single user turn; 0 means no limit */
    maxStepsPerTurn: number;
    /** Repeat-guard warnings in one turn after which the turn stops; 0 disables */
    maxGuardHitsPerTurn: number;
    /** Total tokens (prompt + completion, summed over steps) one user turn may spend; 0 disables */
    maxTokensPerTurn: number;
    /** Cap on output tokens requested per LLM turn */
    maxOutputTokensPerTurn: number;
    /** Consecutive identical failing tool calls before injecting a corrective guard */
    identicalErrorGuardThreshold: number;
    /** How deep subagents may nest (0 disables the `task` tool, 1 = children cannot spawn) */
    maxSubAgentDepth: number;
    /** Step budget for a spawned subagent's single run */
    subAgentMaxSteps: number;
    /** Concurrent subagent runs across the whole agent tree */
    maxParallelSubAgents: number;
    /** Max characters of a subagent's final report returned to its parent */
    subAgentReportMaxChars: number;
  };
  compaction: {
    /** Enable automatic context compaction */
    autoCompact: boolean;
    /** Run Tier 1 deterministic pruning at this fraction of effectiveWindow */
    pruneThresholdRatio: number;
    /** Run Tier 2+3 structured compaction at this fraction of effectiveWindow */
    compactThresholdRatio: number;
    /** Fraction of effectiveWindow preserved verbatim at the tail */
    preserveRecentRatio: number;
    /** Minimum recent messages always preserved verbatim */
    preserveRecentMinMessages: number;
    /** Halt auto-compaction if still >85% after this many consecutive compactions */
    maxConsecutiveCompactions: number;
    /** Max output tokens for the compaction summary model call */
    summaryMaxTokens: number;
    /** Promote durable notes extracted at compaction into project memory */
    consolidateMemory: boolean;
    /** Recent messages protected from Tier 1 deterministic pruning */
    prunerRecentProtectCount: number;
    /** Aged tool outputs longer than this are truncated by Tier 1 pruner */
    prunerAgedOutputMaxChars: number;
    /** Characters kept when Tier 1 pruner truncates an aged tool output */
    prunerAgedOutputKeepChars: number;
    /** Heuristic chars-per-token divisor when provider omits usage */
    charsPerTokenEstimate: number;
    /** Upper cap on reserved output tokens when computing effectiveWindow */
    reservedOutputTokensCap: number;
  };
  memory: {
    /** Max lines loaded from project MEMORY.md */
    maxMemoryLines: number;
    /** Max bytes loaded from project MEMORY.md */
    maxMemoryBytes: number;
    /** Max notes kept on the shared task board */
    maxSharedEntries: number;
    /** Max characters of one shared task board note */
    maxSharedValueChars: number;
    /** Max lines loaded from ~/.apzur/AGENTS.md */
    maxGlobalInstructionsLines: number;
    /** Max bytes loaded from ~/.apzur/AGENTS.md */
    maxGlobalInstructionsBytes: number;
    /** Max lines loaded from repo AGENTS.md / agent.md / CLAUDE.md */
    maxRepoInstructionsLines: number;
    /** Max bytes loaded from repo AGENTS.md / agent.md / CLAUDE.md */
    maxRepoInstructionsBytes: number;
  };
  tools: {
    /** Default lines returned by read_file when limit is omitted */
    readFileDefaultLines: number;
    /** Hard upper cap on lines per read_file call */
    readFileMaxLines: number;
    /** Max characters per line before read_file truncates it */
    readFileMaxLineChars: number;
    /** Default max matches returned by glob */
    globDefaultLimit: number;
    /** Hard upper cap on glob matches */
    globMaxLimit: number;
    /** Default max matches returned by grep */
    grepDefaultLimit: number;
    /** Hard upper cap on grep matches */
    grepMaxLimit: number;
    /** Skip files larger than this (bytes) during grep */
    grepMaxFileBytes: number;
    /** Max characters per matching line in grep */
    grepMaxLineChars: number;
    /** Default shell command timeout (ms) */
    bashDefaultTimeoutMs: number;
    /** Hard upper cap on shell command timeout (ms) */
    bashMaxTimeoutMs: number;
    /** Max bytes returned by bash (using 25% head + 75% tail truncation) */
    bashMaxOutputBytes: number;
    /** Registry-level timeout (ms) for non-interactive tools without their own timeout */
    toolDefaultTimeoutMs: number;
    /** Registry-level hard cap on characters returned by any single tool call */
    toolMaxOutputChars: number;
  };
  router: {
    /** Max retry attempts per provider before failing over */
    maxRetryAttempts: number;
    /** Max wait (ms) for inline 429 retry before failing over to next provider */
    maxInlineRetryWaitMs: number;
    /** Max wait (ms) for local rate-limiter window before failing over */
    localRateLimitInlineWaitMs: number;
    /** Default cooldown (ms) applied to a rate-limited provider */
    defaultCooldownMs: number;
    /** Timeout (ms) for GET /v1/models discovery requests */
    modelDiscoveryTimeoutMs: number;
    /** Wall-clock budget (ms) after which no further failover hops are started (one hop is always allowed) */
    failoverBudgetMs: number;
    /** Abort an attempt that produced no first byte within this time */
    firstByteTimeoutMs: number;
    /** Abort an attempt whose stream sends nothing for this long after it started */
    streamIdleTimeoutMs: number;
    /** Daily headroom fraction below which a cache break may rebalance off the pinned route */
    rebalanceHeadroom: number;
    /** Max route attempts per request */
    maxRouteAttempts: number;
  };
  tui: {
    /** Cache TTL (ms) for PWD file/folder index used by @mentions */
    pathIndexTtlMs: number;
    /** Max workspace entries indexed for @mention autocomplete */
    pathIndexMaxEntries: number;
    /** Max visible items in the floating suggestion popup */
    maxSuggestions: number;
    /** Max characters attached per @mentioned file */
    mentionMaxFileChars: number;
    /** Max directory entries attached per @mentioned folder */
    mentionMaxDirEntries: number;
    /** Max characters kept in live streaming tool output buffer */
    toolStreamBufferChars: number;
  };
}

export type PartialLimitsConfig = {
  [K in keyof LimitsConfig]?: Partial<LimitsConfig[K]>;
};

export const DEFAULT_LIMITS: LimitsConfig = {
  agent: {
    maxStepsPerTurn: 0,
    maxGuardHitsPerTurn: 3,
    maxTokensPerTurn: 0,
    maxOutputTokensPerTurn: 8192,
    identicalErrorGuardThreshold: 3,
    maxSubAgentDepth: 1,
    subAgentMaxSteps: 80,
    maxParallelSubAgents: 3,
    subAgentReportMaxChars: 12000,
  },
  compaction: {
    autoCompact: true,
    pruneThresholdRatio: 0.6,
    compactThresholdRatio: 0.75,
    preserveRecentRatio: 0.15,
    preserveRecentMinMessages: 4,
    maxConsecutiveCompactions: 2,
    summaryMaxTokens: 3000,
    consolidateMemory: true,
    prunerRecentProtectCount: 6,
    prunerAgedOutputMaxChars: 2000,
    prunerAgedOutputKeepChars: 400,
    charsPerTokenEstimate: 3.8,
    reservedOutputTokensCap: 16_384,
  },
  memory: {
    maxMemoryLines: 200,
    maxMemoryBytes: 25 * 1024,
    maxSharedEntries: 50,
    maxSharedValueChars: 500,
    maxGlobalInstructionsLines: 300,
    maxGlobalInstructionsBytes: 32 * 1024,
    maxRepoInstructionsLines: 400,
    maxRepoInstructionsBytes: 48 * 1024,
  },
  tools: {
    readFileDefaultLines: 250,
    readFileMaxLines: 1000,
    readFileMaxLineChars: 2000,
    globDefaultLimit: 100,
    globMaxLimit: 500,
    grepDefaultLimit: 100,
    grepMaxLimit: 300,
    grepMaxFileBytes: 1_048_576,
    grepMaxLineChars: 200,
    bashDefaultTimeoutMs: 120_000,
    bashMaxTimeoutMs: 600_000,
    bashMaxOutputBytes: 16_384,
    toolDefaultTimeoutMs: 120_000,
    toolMaxOutputChars: 100_000,
  },
  router: {
    maxRetryAttempts: 2,
    maxInlineRetryWaitMs: 5000,
    localRateLimitInlineWaitMs: 3000,
    defaultCooldownMs: 15_000,
    modelDiscoveryTimeoutMs: 8000,
    failoverBudgetMs: 45_000,
    firstByteTimeoutMs: 60_000,
    streamIdleTimeoutMs: 90_000,
    rebalanceHeadroom: 0.1,
    maxRouteAttempts: 12,
  },
  tui: {
    pathIndexTtlMs: 4000,
    pathIndexMaxEntries: 1500,
    maxSuggestions: 8,
    mentionMaxFileChars: 12_000,
    mentionMaxDirEntries: 60,
    toolStreamBufferChars: 4000,
  },
};

export function mergeLimits(base: LimitsConfig, override?: PartialLimitsConfig): LimitsConfig {
  return {
    agent: { ...base.agent, ...(override?.agent ?? {}) },
    compaction: { ...base.compaction, ...(override?.compaction ?? {}) },
    memory: { ...base.memory, ...(override?.memory ?? {}) },
    tools: { ...base.tools, ...(override?.tools ?? {}) },
    router: { ...base.router, ...(override?.router ?? {}) },
    tui: { ...base.tui, ...(override?.tui ?? {}) },
  };
}
