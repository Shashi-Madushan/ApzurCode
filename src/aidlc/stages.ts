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
  perUnit?: boolean;
  requires?: string;
  rules?: string;
  routing?: string;
  writesCode?: boolean;
  freeBash?: boolean;
}

export const DOCS_DIR = "aidlc-docs";
const INCEPTION = `${DOCS_DIR}/inception`;
const DESIGN = `${INCEPTION}/application-design`;
const BUILD = `${DOCS_DIR}/construction/build-and-test`;
const unitDir = `${DOCS_DIR}/construction/{unit}`;
const unitPlan = (name: string) => `${DOCS_DIR}/construction/plans/{unit}-${name}-plan.md`;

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
Write the findings to the output file. Keep it under 40 lines.`,
    routing: `${ROUTING} for reverse-engineering: run only for brownfield code with no ${INCEPTION}/reverse-engineering/ folder yet.`,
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
Then write the requirements document: intent, functional requirements, non-functional requirements, constraints, out of scope, and assumptions. Number each requirement so later stages can trace to it.`,
    routing: `${ROUTING} for user-stories. Run it for new user-facing features, changed user workflows, several user types, customer-facing APIs, or ambiguous or complex business rules; when in doubt, run it. Skip it for pure refactoring, isolated bug fixes, infrastructure-only work, developer tooling and documentation-only changes.`,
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
Break the work into units (one unit if the change is small), with the build order and the risks. Keep it under 60 lines. The user can override your choices at the approval step.`,
    routing: `${ROUTING} for each of: application-design (new components or services, or business rules that need defining), units-generation (the system needs splitting into several units of work), functional-design (new data models or complex business logic), nfr-requirements (performance, security or scalability needs, or a tech stack still to choose), nfr-design, infrastructure-design (new infrastructure or deployment), code-generation, build-and-test. The construction stages run once per unit; to treat one unit differently write \`- <stage-id>@<unit-name>: run|skip — <reason>\`.`,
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
- unit-of-work.md: a \`## Units\` section with one line per unit, in build order (dependencies first), in the form \`- <unit-name>: <responsibility>\`, then details per unit and, for greenfield, the code organisation.
- unit-of-work-dependency.md: dependency matrix and build order.
- unit-of-work-story-map.md: which stories belong to which unit (skip if there are no stories).
Every story must be assigned to a unit.`,
  },
  {
    id: "functional-design",
    title: "Functional Design",
    phase: "construction",
    perUnit: true,
    gate: true,
    conditional: true,
    skipByDefault: true,
    output: `${unitDir}/functional-design/business-logic-model.md`,
    inputs: ["requirements-analysis", "user-stories", "application-design", "units-generation"],
    plan: {
      output: unitPlan("functional-design"),
      prompt: `Write a plan for the detailed, technology-agnostic business design of this unit, with a [ ] checkbox on every step. Ask questions about business logic and workflows, domain entities and relationships, business rules and validation, data flow, integrations, error handling and edge cases (and UI components if the unit has a frontend).`,
    },
    prompt: `Follow the approved plan. Write in ${unitDir}/functional-design/: business-logic-model.md (workflows and algorithms), business-rules.md (rules, validation, constraints), domain-entities.md (entities and relationships), and frontend-components.md only if the unit has a UI. No infrastructure concerns here.`,
  },
  {
    id: "nfr-requirements",
    title: "NFR Requirements",
    phase: "construction",
    perUnit: true,
    gate: true,
    conditional: true,
    skipByDefault: true,
    output: `${unitDir}/nfr-requirements/nfr-requirements.md`,
    inputs: ["requirements-analysis", "application-design", "functional-design"],
    plan: {
      output: unitPlan("nfr-requirements"),
      prompt: `Write a plan for assessing this unit's non-functional requirements, with a [ ] checkbox on every step. Ask questions about scalability, performance targets, availability, security, reliability, maintainability and technology choices.`,
    },
    prompt: `Follow the approved plan. Write in ${unitDir}/nfr-requirements/: nfr-requirements.md (measurable targets per category) and tech-stack-decisions.md (choices with reasons).`,
  },
  {
    id: "nfr-design",
    title: "NFR Design",
    phase: "construction",
    perUnit: true,
    gate: true,
    conditional: true,
    skipByDefault: true,
    requires: "nfr-requirements",
    output: `${unitDir}/nfr-design/nfr-design-patterns.md`,
    inputs: ["functional-design", "nfr-requirements"],
    plan: {
      output: unitPlan("nfr-design"),
      prompt: `Write a plan for turning the NFR requirements into design patterns and logical components for this unit, with a [ ] checkbox on every step. Ask questions about resilience, scalability, performance and security patterns.`,
    },
    prompt: `Follow the approved plan. Write in ${unitDir}/nfr-design/: nfr-design-patterns.md (patterns chosen and where they apply) and logical-components.md (queues, caches and similar components).`,
  },
  {
    id: "infrastructure-design",
    title: "Infrastructure Design",
    phase: "construction",
    perUnit: true,
    gate: true,
    conditional: true,
    skipByDefault: true,
    output: `${unitDir}/infrastructure-design/infrastructure-design.md`,
    inputs: ["functional-design", "nfr-requirements", "nfr-design"],
    plan: {
      output: unitPlan("infrastructure-design"),
      prompt: `Write a plan for mapping this unit onto infrastructure, with a [ ] checkbox on every step. Ask questions about deployment environment, compute, storage, networking, monitoring and cloud services.`,
    },
    prompt: `Follow the approved plan. Write in ${unitDir}/infrastructure-design/: infrastructure-design.md (services and resources) and deployment-architecture.md.`,
  },
  {
    id: "code-generation",
    title: "Code Generation",
    phase: "construction",
    perUnit: true,
    writesCode: true,
    gate: true,
    output: `${unitDir}/code/code-summary.md`,
    inputs: ["requirements-analysis", "user-stories", "application-design", "units-generation", "functional-design", "nfr-requirements", "nfr-design", "infrastructure-design"],
    rules: `Application code goes in the workspace root following the project's existing structure, never in ${DOCS_DIR}/. Only the markdown summary goes in ${unitDir}/code/. In existing code modify files in place; never create copies such as name_new.ts. Do not start any later stage; do not ask questions in chat. End with a short summary of what you produced.`,
    plan: {
      output: unitPlan("code-generation"),
      prompt: `Write a code generation plan for this unit with numbered steps and a [ ] checkbox on every step. Give exact file paths (never inside ${DOCS_DIR}/), say which stories each step covers, and for existing code list the files to modify. Cover, as they apply: project structure setup (new projects), business logic, its unit tests, API layer and tests, data layer and tests, frontend, migrations, documentation, deployment files. Ask only questions that block the plan.`,
    },
    prompt: `Follow the approved plan one step at a time: generate the code and its tests in the workspace root, run the unit's tests when possible, and tick each plan checkbox as soon as that step is done. Then write ${unitDir}/code/code-summary.md listing files created and modified (with paths), tests added, and anything left open.`,
  },
  {
    id: "build-and-test",
    title: "Build and Test",
    phase: "construction",
    freeBash: true,
    gate: true,
    output: `${BUILD}/build-and-test-summary.md`,
    inputs: ["units-generation", "code-generation"],
    rules: `Write documents only in ${BUILD}/. Run the real build and test commands with bash and record the actual results; if something fails, say so plainly in the summary instead of hiding it, and change application code only if the user asks for a fix. Do not ask questions in chat. End with a short summary.`,
    prompt: `Build all units and test them. Write in ${BUILD}/: build-instructions.md (prerequisites, steps, expected output), unit-test-instructions.md, integration-test-instructions.md (scenarios between units), performance-test-instructions.md only if performance matters, and build-and-test-summary.md with what you ran, the exact results (build status, tests passed and failed) and open problems.`,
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
