import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { STAGES } from "../../src/aidlc/stages.ts";
import { startFakeProvider } from "../../tests/integration/harness.ts";

const work = process.argv[2]!;
const home = join(work, "home");
const ws = join(work, "my-app");
mkdirSync(join(ws, "src"), { recursive: true });
mkdirSync(home, { recursive: true });
process.env.APZUR_HOME = home;

writeFileSync(
  join(ws, "src/api.ts"),
  `export async function fetchUser(id: string) {\n  const res = await fetch(\`/users/\${id}\`);\n  return res.json();\n}\n`
);
writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "demo-app", scripts: { lint: "echo lint clean" } }, null, 2));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws });
execFileSync("git", ["-c", "user.email=d@d", "-c", "user.name=demo", "add", "."], { cwd: ws });
execFileSync("git", ["-c", "user.email=d@d", "-c", "user.name=demo", "commit", "-qm", "init"], { cwd: ws });

const ROUTING: Record<string, string> = {
  "workspace-detection": "## Stage routing\n- reverse-engineering: skip — existing small app, no deep analysis needed\n",
  "requirements-analysis": "## Stage routing\n- user-stories: skip — small internal change\n",
  "workflow-planning": "## Stage routing\n- application-design: skip — no new components\n- units-generation: skip — one unit\n",
};

function aidlcReply(req: { messages: Array<{ role: string; content: unknown }> }) {
  const last = [...req.messages].reverse().find((m) => m.role === "user" && String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const text = String(last.content);
  const stage = STAGES.find((st) => text.includes(`# AI-DLC stage: ${st.title} (`))!;
  const unit = /, unit: ([a-z0-9-]+)/.exec(text)?.[1];
  const results = req.messages.slice(req.messages.indexOf(last)).filter((m) => m.role === "tool").length;
  const at = (p: string) => (unit ? p.replaceAll("{unit}", unit) : p);
  const questions = "aidlc-docs/requirements-analysis-questions.md";
  let writes: Array<{ path: string; content: string }>;
  if (text.includes("part 1: planning")) writes = [{ path: at(stage.plan!.output), content: "# Plan\n- [x] step one\n" }];
  else if (stage.id === "requirements-analysis" && !text.includes("answered the questions file"))
    writes = [{ path: questions, content: "# Questions\n\n## Question 1\nWhich retry policy should fetchUser use?\n\nA) 3 fixed retries\n\nB) Exponential backoff\n\nX) Other (please describe after [Answer]: tag below)\n\n[Answer]: \n" }];
  else {
    const doc = { path: at(stage.output), content: `# ${stage.title}\n\n- fetchUser retries failed requests\n${ROUTING[stage.id] ?? ""}` };
    writes = stage.id === "code-generation" ? [{ path: "src/retry.ts", content: "export const retries = 3;\n" }, doc] : [doc];
  }
  if (results < writes.length) return { text: `Writing ${stage.title}.`, toolCalls: [{ name: "write_file", args: writes[results]! }], usage: { prompt: 1800, completion: 90 } };
  return { text: `${stage.title} written.`, usage: { prompt: 2000, completion: 30 } };
}

const provider = startFakeProvider((req) => {
  const aidlc = aidlcReply(req);
  if (aidlc) return aidlc;
  const results = req.messages.filter((m) => m.role === "tool").length;
  const prompt = String([...req.messages].reverse().find((m) => m.role === "user")?.content ?? "");
  if (!prompt.includes("retry")) return { text: "Hi! Ask me to change code in this workspace.", usage: { prompt: 3200, completion: 14 } };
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
  return { text: "Done. fetchUser now retries up to 3 times on non-OK responses, and lint is clean.", usage: { prompt: 4900, completion: 60 } };
});

const { ProviderRegistry } = await import("../../src/providers/registry.ts");
const registry = new ProviderRegistry();
registry.addOrUpdateProvider({ id: "demo", name: "Demo", type: "openai-compatible", baseUrl: provider.url, apiKeyRequired: false, enabled: true });
registry.setFallbackChain([{ providerId: "demo", modelId: "demo-model" }]);
console.log(`READY ${ws}`);
setInterval(() => undefined, 1 << 30);
