export function buildCompactionSystemPrompt(): string {
  return `You are a precision technical context compactor for a CLI coding agent.
Your job is to compress older conversation history into a structured handoff summary so the coding agent can continue seamlessly without re-reading unchanged files or repeating failed attempts.

You MUST output the following exact Markdown sections (write "None" if a section has nothing to record):

## Session Intent & Constraints
- User's overarching goal, explicit requirements, negative constraints, and coding preferences.

## Files Modified & Read
- Exact file paths modified or created, and a brief note on what changed.
- Key files inspected that inform the next step.

## Key Architectural Decisions
- Concrete design choices made and why.

## Rejected Approaches & Resolved Pitfalls
- Approaches that failed or were rejected by the user, plus root causes of fixed bugs so the agent does NOT repeat them.

## Durable Project Memory
- Facts that will still be true in future sessions on this project and are worth persisting: architectural decisions, conventions, pitfalls with their root causes. One self-contained bullet per fact. Write "None" if nothing qualifies.

## Verification & Test Status
- Commands/tests run and whether they passed or failed (include exact error summaries for any still-failing checks).

## Current State & Exact Next Step
- Precisely where work left off and the immediate next action to take.

Be dense, exact, and factual. Preserve file paths, symbol names, CLI commands, and error messages verbatim.`;
}

export function buildCompactionUserPrompt(transcript: string, focus?: string, previousSummary?: string): string {
  const focusClause = focus
    ? `\n\nSPECIAL COMPACTION FOCUS FROM USER:\n${focus}\n`
    : "";
  const previousClause = previousSummary
    ? `\n\nAn existing summary of EARLIER history follows. Merge the new history into it: keep facts that still matter, drop obsolete ones, and keep the same sections.\n<previous_summary>\n${previousSummary}\n</previous_summary>`
    : "";
  return `Compress the following coding session history into the required structured handoff sections.${focusClause}${previousClause}\n\n<session_history>\n${transcript}\n</session_history>`;
}
