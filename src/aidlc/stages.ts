export type AidlcPhase = "inception" | "construction";

export interface AidlcPlanPart {
  output: string;
  prompt: string;
}

export interface AidlcStage {
  id: string;
  title: string;
  phase: AidlcPhase;
  gate: boolean;
  output: string;
  inputs: string[];
  prompt: string;
  conditional?: boolean;
  skipByDefault?: boolean;
  plan?: AidlcPlanPart;
}

export const DOCS_DIR = "aidlc-docs";
const INCEPTION = `${DOCS_DIR}/inception`;
const DESIGN = `${INCEPTION}/application-design`;

const ROUTING = "Under a `## Stage routing` heading write one line per stage in the form `- <stage-id>: run|skip — <reason>`";

export const STAGES: AidlcStage[] = [
  {
    id: "workspace-detection",
    title: "Workspace Detection",
    phase: "inception",
    gate: false,
    output: `${INCEPTION}/workspace-detection.md`,
    inputs: [],
    prompt: `Scan the workspace with list_dir, glob and read_file. Decide whether it is greenfield (no source code) or brownfield (existing code). Record the project type, languages, build and test commands, and the main directories.
${ROUTING} for reverse-engineering: run only for brownfield code with no ${INCEPTION}/reverse-engineering/ folder yet.
Write the findings to the output file. Keep it under 40 lines.`,
  },
  {
    id: "reverse-engineering",
    title: "Reverse Engineering",
    phase: "inception",
    gate: true,
    conditional: true,
    skipByDefault: true,
    output: `${INCEPTION}/reverse-engineering/architecture.md`,
    inputs: ["workspace-detection"],
    prompt: `Analyse the existing codebase. Delegate broad reading to the task tool (explore) and keep your own context small.
Write these files in ${INCEPTION}/reverse-engineering/: business-overview.md (what the system does and its business transactions), architecture.md (components and how they interact, with a Mermaid diagram), code-structure.md, api-documentation.md, component-inventory.md, technology-stack.md, dependencies.md.
Cite real file paths. Do not invent components.`,
  },
  {
    id: "requirements-analysis",
    title: "Requirements Analysis",
    phase: "inception",
    gate: true,
    output: `${INCEPTION}/requirements.md`,
    inputs: ["workspace-detection", "reverse-engineering"],
    prompt: `Analyse the request and choose a depth: minimal (simple and clear), standard, or comprehensive (complex or risky). State the depth and why.
If anything that changes the design is unclear, write questions to the questions file and stop; otherwise skip the questions.
Then write the requirements document: intent, functional requirements, non-functional requirements, constraints, out of scope, and assumptions. Number each requirement so later stages can trace to it.
${ROUTING} for user-stories. Run it for new user-facing features, changed user workflows, several user types, customer-facing APIs, or ambiguous or complex business rules; when in doubt, run it. Skip it for pure refactoring, isolated bug fixes, infrastructure-only work, developer tooling and documentation-only changes.`,
  },
  {
    id: "user-stories",
    title: "User Stories",
    phase: "inception",
    gate: true,
    conditional: true,
    output: `${INCEPTION}/user-stories/stories.md`,
    inputs: ["workspace-detection", "reverse-engineering", "requirements-analysis"],
    plan: {
      output: `${INCEPTION}/plans/story-generation-plan.md`,
      prompt: `Write a story generation plan as a product owner. Put a [ ] checkbox on every step and sub-step. Include the breakdown options (user-journey, feature, persona, domain, epic) with trade-offs, as a question.
Ask questions wherever an answer would improve the stories: personas, granularity, format, acceptance criteria, user journeys, business context, constraints.
Mandatory plan steps: generate stories.md and personas.md, follow INVEST (independent, negotiable, valuable, estimable, small, testable), give each story acceptance criteria, map personas to stories.`,
    },
    prompt: `Follow the approved plan. Write ${INCEPTION}/user-stories/stories.md and ${INCEPTION}/user-stories/personas.md.
Each story has an id (US-1, US-2, ...), "As a <persona> I want <goal> so that <benefit>", acceptance criteria, the persona, and the requirement numbers it covers.`,
  },
  {
    id: "workflow-planning",
    title: "Workflow Planning",
    phase: "inception",
    gate: true,
    output: `${INCEPTION}/workflow-plan.md`,
    inputs: ["workspace-detection", "reverse-engineering", "requirements-analysis", "user-stories"],
    prompt: `Plan how the rest of the work will be done, with a depth (minimal, standard, comprehensive) for each stage that runs.
${ROUTING} for each of: application-design (new components or services, or business rules that need defining), units-generation (the system needs splitting into several units of work), functional-design, nfr-requirements, nfr-design, infrastructure-design, code-generation, build-and-test.
Break the work into units (one unit if the change is small), with the build order and the risks. Keep it under 60 lines. The user can override your choices at the approval step.`,
  },
  {
    id: "application-design",
    title: "Application Design",
    phase: "inception",
    gate: true,
    conditional: true,
    output: `${DESIGN}/application-design.md`,
    inputs: ["workspace-detection", "reverse-engineering", "requirements-analysis", "user-stories", "workflow-planning"],
    plan: {
      output: `${INCEPTION}/plans/application-design-plan.md`,
      prompt: `Write a plan for the high-level application design with a [ ] checkbox on every step. Ask questions about component boundaries, responsibilities, service layer, dependencies and communication patterns, design patterns and existing conventions.`,
    },
    prompt: `Follow the approved plan. Write in ${DESIGN}/: components.md (each component, its purpose and responsibilities), component-methods.md (method signatures, inputs and outputs; detailed business rules come later), services.md (orchestration), component-dependency.md (who depends on whom, data flow), and application-design.md consolidating them.
Reuse existing components in brownfield code instead of duplicating them.`,
  },
  {
    id: "units-generation",
    title: "Units Generation",
    phase: "inception",
    gate: true,
    conditional: true,
    output: `${DESIGN}/unit-of-work.md`,
    inputs: ["requirements-analysis", "user-stories", "workflow-planning", "application-design"],
    plan: {
      output: `${INCEPTION}/plans/unit-of-work-plan.md`,
      prompt: `Write a plan for splitting the system into units of work with a [ ] checkbox on every step. Ask questions about story grouping, dependencies, team ownership, deployment and scaling differences, business domains and (greenfield only) code organisation.`,
    },
    prompt: `Follow the approved plan. Write in ${DESIGN}/:
- unit-of-work.md: a \`## Units\` section with one line per unit in the form \`- <unit-name>: <responsibility>\`, then details per unit and, for greenfield, the code organisation.
- unit-of-work-dependency.md: dependency matrix and build order.
- unit-of-work-story-map.md: which stories belong to which unit (skip if there are no stories).
Every story must be assigned to a unit.`,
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
