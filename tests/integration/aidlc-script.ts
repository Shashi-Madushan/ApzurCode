import { STAGES } from "../../src/aidlc/stages.ts";
import type { RecordedRequest, ScriptedReply } from "./harness.ts";

const ROUTING: Record<string, string> = {
  "workspace-detection": "- reverse-engineering: skip — greenfield\n",
  "requirements-analysis": "- user-stories: run — new user-facing endpoint\n",
  "workflow-planning": "- application-design: skip — no new components\n- units-generation: skip — one unit\n",
};

const QUESTIONS = "aidlc-docs/requirements-analysis-questions.md";
const asked = "## Question 1\nWhich style?\n\nA) simple\n\nX) Other\n\n[Answer]: ";

export function currentTask(req: RecordedRequest) {
  const last = [...req.messages].reverse().find((m) => m.role === "user" && String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const text = String(last.content);
  const stage = STAGES.find((s) => text.includes(`# AI-DLC stage: ${s.title} (`))!;
  const unit = /, unit: ([a-z0-9-]+)/.exec(text)?.[1];
  const results = req.messages.slice(req.messages.indexOf(last)).filter((m) => m.role === "tool").length;
  return { stage, unit, results, plan: text.includes("part 1: planning"), answered: text.includes("answered the questions file") };
}

type Task = NonNullable<ReturnType<typeof currentTask>>;

function writesFor(cur: Task, withQuestions: boolean): Array<{ path: string; content: string }> {
  const at = (p: string) => (cur.unit ? p.replaceAll("{unit}", cur.unit) : p);
  if (cur.plan) return [{ path: at(cur.stage.plan!.output), content: "- [x] write the endpoint\n" }];
  const doc = { path: at(cur.stage.output), content: `# ${cur.stage.title}\n${ROUTING[cur.stage.id] ?? ""}` };
  if (withQuestions && cur.stage.id === "requirements-analysis") {
    return cur.answered ? [{ path: QUESTIONS, content: `${asked}A\n` }, doc] : [{ path: QUESTIONS, content: asked }];
  }
  return cur.stage.id === "code-generation" ? [{ path: "src/health.ts", content: "export const health = () => ({ ok: true });\n" }, doc] : [doc];
}

export function aidlcScript(withQuestions = false, probe?: (cur: Task) => { name: string; args: Record<string, unknown> } | null) {
  return (req: RecordedRequest): ScriptedReply => {
    const cur = currentTask(req)!;
    const attempt = probe?.(cur) ?? null;
    if (attempt) {
      if (cur.results === 0) return { toolCalls: [attempt] };
      cur.results -= 1;
    }
    const writes = writesFor(cur, withQuestions);
    if (cur.results >= writes.length) return { text: `${cur.stage.title} written.`, usage: { prompt: 40, completion: 5 } };
    return { toolCalls: [{ name: "write_file", args: writes[cur.results]! }] };
  };
}
