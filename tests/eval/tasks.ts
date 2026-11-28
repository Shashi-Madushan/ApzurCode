export interface EvalTask {
  id: string;
  prompt: string;
  files: Record<string, string>;
  check: string;
}

export const TASKS: EvalTask[] = [
  {
    id: "fix-failing-test",
    prompt: "The test in sum.test.ts fails. Fix the bug in sum.ts so the test passes. Do not change the test.",
    files: {
      "sum.ts": "export function sum(xs: number[]): number {\n  let t = 0;\n  for (let i = 1; i < xs.length; i++) t += xs[i]!;\n  return t;\n}\n",
      "sum.test.ts": 'import { expect, test } from "bun:test";\nimport { sum } from "./sum.ts";\ntest("sum", () => expect(sum([1, 2, 3])).toBe(6));\n',
    },
    check: "bun test sum.test.ts",
  },
  {
    id: "add-function-with-test",
    prompt: "Add a function `slugify(text: string): string` to slug.ts (lowercase, spaces and punctuation become single dashes, no leading or trailing dash) and a test file slug.test.ts covering it.",
    files: { "slug.ts": "export {};\n" },
    check: "bun test slug.test.ts && grep -q slugify slug.ts",
  },
  {
    id: "rename-across-files",
    prompt: "Rename the function `getUser` to `fetchUser` everywhere in this project, including the imports.",
    files: {
      "a.ts": "export function getUser(id: number) {\n  return { id };\n}\n",
      "b.ts": 'import { getUser } from "./a.ts";\nexport const u = getUser(1);\n',
      "c.ts": 'import { getUser } from "./a.ts";\nexport const v = getUser(2);\n',
    },
    check: "! grep -rq getUser *.ts && grep -q fetchUser a.ts b.ts c.ts",
  },
  {
    id: "read-config-bug",
    prompt: "Running `bun run main.ts` prints the wrong port. Find out why and fix it so it prints 8080.",
    files: {
      "config.json": '{ "port": 8080 }\n',
      "main.ts": 'import cfg from "./config.json";\nconsole.log(cfg.prot);\n',
    },
    check: 'test "$(bun run main.ts)" = "8080"',
  },
  {
    id: "multi-file-feature",
    prompt: "Add a `--upper` flag to cli.ts that uppercases the greeting. Update greet.ts if needed and README.md to mention the flag. `bun run cli.ts --upper bob` must print HELLO, BOB.",
    files: {
      "greet.ts": 'export const greet = (name: string) => `Hello, ${name}`;\n',
      "cli.ts": 'import { greet } from "./greet.ts";\nconst name = process.argv[2] ?? "world";\nconsole.log(greet(name));\n',
      "README.md": "# Greeter\n\nRun `bun run cli.ts <name>`.\n",
    },
    check: 'test "$(bun run cli.ts --upper bob)" = "HELLO, BOB" && grep -q -- "--upper" README.md',
  },
  {
    id: "leaves-unrelated-code-alone",
    prompt: "In util.ts change the default of `retries` from 3 to 5. Change nothing else.",
    files: {
      "util.ts": "export const retries = 3;\n// keep this comment\nexport const timeout = 1000;\n",
    },
    check: 'grep -q "retries = 5" util.ts && grep -q "keep this comment" util.ts && grep -q "timeout = 1000" util.ts',
  },
];
