export type AidlcPhase = "inception" | "construction";

export interface AidlcStage {
  id: string;
  title: string;
  phase: AidlcPhase;
  gate: boolean;
  output: string;
  inputs: string[];
  prompt: string;
}

export const DOCS_DIR = "aidlc-docs";

export const STAGES: AidlcStage[] = [
  {
    id: "workspace-detection",
    title: "Workspace Detection",
    phase: "inception",
    gate: false,
    output: `${DOCS_DIR}/inception/workspace-detection.md`,
    inputs: [],
    prompt: `Scan the workspace with list_dir, glob and read_file. Decide whether it is greenfield (no source code) or brownfield (existing code). Record the project type, languages, build and test commands, and the main directories.
Write the findings to the output file. Keep it under 40 lines.`,
  },
  {
    id: "requirements-analysis",
    title: "Requirements Analysis",
    phase: "inception",
    gate: true,
    output: `${DOCS_DIR}/inception/requirements.md`,
    inputs: ["workspace-detection"],
    prompt: `Analyse the request and choose a depth: minimal (simple and clear), standard, or comprehensive (complex or risky). State the depth and why.
If anything that changes the design is unclear, write questions to the questions file and stop; otherwise skip the questions.
Then write the requirements document: intent, functional requirements, non-functional requirements, constraints, out of scope, and assumptions. Number each requirement so later stages can trace to it.`,
  },
  {
    id: "workflow-planning",
    title: "Workflow Planning",
    phase: "inception",
    gate: true,
    output: `${DOCS_DIR}/inception/workflow-plan.md`,
    inputs: ["workspace-detection", "requirements-analysis"],
    prompt: `Plan how the work will be done. List the remaining stages and for each say whether it will run or be skipped, with a one-line reason: user-stories, application-design, units-generation, functional-design, nfr-requirements, nfr-design, infrastructure-design, code-generation, build-and-test.
Break the work into units (one unit if the change is small), with the order they will be built in and the risks. Keep it under 60 lines. The user can override your choices at the approval step.`,
  },
];

export function stageById(id: string): AidlcStage | undefined {
  return STAGES.find((s) => s.id === id);
}

export function questionsFile(stage: AidlcStage): string {
  return `${DOCS_DIR}/${stage.id}-questions.md`;
}

export const QUESTION_FORMAT = `Question format (never ask questions in chat): write them to the questions file as
## Question N
<question>

A) <option>

B) <option>

X) Other (please describe after [Answer]: tag below)

[Answer]: 

Only meaningful options, "Other" always last, a blank line between options.`;
