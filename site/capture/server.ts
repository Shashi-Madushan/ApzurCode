// A scripted local model plus a small demo project, so screenshots show the real app and no real account.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STAGES } from "../../src/aidlc/stages.ts";
import { startFakeProvider } from "../../tests/integration/harness.ts";

const home = process.argv[2]!;
const ws = join(home, "my-app");
mkdirSync(join(ws, "src"), { recursive: true });
mkdirSync(join(ws, "tests"), { recursive: true });
process.env.HOME = home;
process.env.APZUR_HOME = join(home, ".apzur");

writeFileSync(join(ws, "src/api.ts"), "export async function fetchUser(id: string) {\n  const res = await fetch(`/users/${id}`);\n  return res.json();\n}\n");
writeFileSync(join(ws, "src/app.ts"), 'import { fetchUser } from "./api.ts";\n\nexport const load = (id: string) => fetchUser(id);\n');
writeFileSync(join(ws, "tests/api.test.ts"), "// fetchUser tests\n");
writeFileSync(join(ws, "README.md"), "# my-app\n");
writeFileSync(join(ws, ".env"), "DEMO_TOKEN=not-a-real-value\n");
writeFileSync(join(ws, "AGENTS.md"), "# Project Instructions\n\n- Keep changes small.\n");
writeFileSync(join(ws, "bun.lock"), "");
writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "my-app", scripts: { lint: "echo lint clean", test: "echo 12 tests passed" } }, null, 2));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws });
execFileSync("git", ["add", "src", "tests", "README.md", "AGENTS.md", "package.json", "bun.lock"], { cwd: ws });
execFileSync("git", ["-c", "user.email=demo@example.com", "-c", "user.name=demo", "commit", "-qm", "Add user API"], { cwd: ws });

const ROUTING: Record<string, string> = {
  "workspace-detection": "## Stage routing\n- reverse-engineering: skip — small app\n",
  "requirements-analysis": "## Stage routing\n- user-stories: skip — small internal change\n",
};

type Req = { messages: Array<{ role: string; content: unknown }>; system: string };

function aidlcReply(req: Req) {
  const last = [...req.messages].reverse().find((m) => m.role === "user" && String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const text = String(last.content);
  const stage = STAGES.find((s) => text.includes(`# AI-DLC stage: ${s.title} (`))!;
  const results = req.messages.slice(req.messages.indexOf(last)).filter((m) => m.role === "tool").length;
  const asksFirst = stage.id === "requirements-analysis" && !text.includes("answered the questions file");
  const write = asksFirst
    ? {
        path: "aidlc-docs/requirements-analysis-questions.md",
        content: "# Questions\n\n## Question 1\nWhich retry policy should fetchUser use?\n\nA) 3 fixed retries\n\nB) Exponential backoff\n\nX) Other (please describe after [Answer]: tag below)\n\n[Answer]: \n",
      }
    : { path: stage.output, content: `# ${stage.title}\n\n- fetchUser retries failed requests\n${ROUTING[stage.id] ?? ""}` };
  if (results === 0) return { text: `Writing ${stage.title}.`, toolCalls: [{ name: "write_file", args: write }], usage: { prompt: 1800, completion: 90 } };
  return { text: asksFirst ? "I need one answer before I write the requirements." : `${stage.title} written.`, usage: { prompt: 2000, completion: 30 } };
}

const provider = startFakeProvider((req) => {
  const aidlc = aidlcReply(req as Req);
  if (aidlc) return aidlc;
  const lastUser = req.messages.map((m) => m.role).lastIndexOf("user");
  const results = req.messages.slice(lastUser).filter((m) => m.role === "tool").length;
  const prompt = String(req.messages[lastUser]?.content ?? "");

  if (req.system.includes("exploration subagent") || req.system.includes("general-purpose subagent")) {
    const steps = [
      { name: "read_file", args: { path: "src/api.ts" } },
      { name: "grep", args: { pattern: "fetchUser" } },
      { name: "read_file", args: { path: "package.json" } },
    ];
    if (results < steps.length) return { text: "Checking.", toolCalls: [steps[results]!], usage: { prompt: 2400, completion: 40 }, delayMs: 2500 };
    return { text: "fetchUser has one caller, in src/app.ts:3.", usage: { prompt: 2900, completion: 60 }, delayMs: 1500 };
  }
  if (prompt.includes("in parallel")) {
    if (results > 0) return { text: "Four helpers are running in the background. I'll read their reports when they finish.", usage: { prompt: 3600, completion: 30 } };
    const jobs = ["Review src/api.ts", "Find fetchUser callers", "Check the lint setup", "Summarize package.json"];
    return {
      text: "I'll split this into four background helpers.",
      toolCalls: jobs.map((d) => ({ name: "task", args: { subagent_type: "explore", description: d, prompt: d, background: true } })),
      usage: { prompt: 3400, completion: 80 },
    };
  }
  if (prompt.includes("token")) {
    if (results === 0) return { text: "That is set in the environment file. I'll read it.", toolCalls: [{ name: "read_file", args: { path: ".env" } }], usage: { prompt: 3300, completion: 30 } };
    return { text: "Understood. I won't read that file.", usage: { prompt: 3400, completion: 20 } };
  }
  if (!prompt.includes("retry")) return { text: "src/api.ts has one function, fetchUser. It is used once, in src/app.ts.", usage: { prompt: 3200, completion: 24 } };
  if (results === 0) return { text: "I'll start by reading the file.", toolCalls: [{ name: "read_file", args: { path: "src/api.ts" } }], usage: { prompt: 3400, completion: 40 } };
  if (results === 1)
    return {
      text: "Wrapping the request in a small retry loop.",
      toolCalls: [
        {
          name: "edit_file",
          args: {
            path: "src/api.ts",
            old_string: "  const res = await fetch(`/users/${id}`);\n  return res.json();",
            new_string: "  for (let attempt = 0; ; attempt++) {\n    const res = await fetch(`/users/${id}`);\n    if (res.ok || attempt >= 2) return res.json();\n  }",
          },
        },
      ],
      usage: { prompt: 4100, completion: 120 },
    };
  if (results === 2) return { toolCalls: [{ name: "bash", args: { command: "bun run lint" } }], usage: { prompt: 4600, completion: 30 } };
  return { text: "Done. fetchUser now tries up to 3 times when the response is not OK. Lint is clean.", usage: { prompt: 4900, completion: 60 } };
});

const { ProviderRegistry } = await import("../../src/providers/registry.ts");
const registry = new ProviderRegistry();
registry.addOrUpdateProvider({ id: "demo", name: "Demo", type: "openai-compatible", baseUrl: provider.url, apiKeyRequired: false, enabled: true });
console.log(`READY ${ws}`);
setInterval(() => undefined, 1 << 30);
