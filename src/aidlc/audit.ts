import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DOCS_DIR } from "./stages.ts";

export interface AuditEntry {
  heading: string;
  input?: string;
  response?: string;
  context?: string;
}

export function auditPath(root: string): string {
  return join(root, DOCS_DIR, "audit.md");
}

export function appendAudit(root: string, entry: AuditEntry, now = new Date()): void {
  mkdirSync(join(root, DOCS_DIR), { recursive: true });
  const lines = [`## ${entry.heading}`, `**Timestamp**: ${now.toISOString()}`];
  if (entry.input !== undefined) lines.push(`**User Input**: ${JSON.stringify(entry.input)}`);
  if (entry.response !== undefined) lines.push(`**AI Response**: ${JSON.stringify(entry.response)}`);
  if (entry.context) lines.push(`**Context**: ${entry.context}`);
  appendFileSync(auditPath(root), `${lines.join("\n")}\n\n---\n\n`);
}
