import { describe, expect, test } from "bun:test";
import { applyAnswers, isOtherOption, openQuestions, parseQuestions } from "../../src/aidlc/questions.ts";
import { buildAidlcBox, createGateModal, createQuestionsModal, handleAidlcKey } from "../../src/tui/aidlc-panel.ts";

const SAMPLE = `# Questions

## Question 1
Which retry policy?

A) 3 fixed retries

B) Exponential backoff

X) Other (please describe after [Answer]: tag below)

[Answer]: 

## Question 2
Is logging needed?

A) Yes

B) No

[Answer]: A

## Question 3
Anything else to know?

[Answer]: 
`;

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("question parsing", () => {
  test("finds questions, options and answered state", () => {
    const qs = parseQuestions(SAMPLE);
    expect(qs.map((q) => q.title)).toEqual(["Which retry policy?", "Is logging needed?", "Anything else to know?"]);
    expect(qs[0]!.options.map((o) => o.letter)).toEqual(["A", "B", "X"]);
    expect(qs.map((q) => q.answered)).toEqual([false, true, false]);
    expect(qs[2]!.options).toEqual([]);
    expect(openQuestions(SAMPLE).map((q) => q.ordinal)).toEqual([0, 2]);
    expect(isOtherOption(qs[0]!.options[2]!)).toBe(true);
    expect(isOtherOption(qs[0]!.options[0]!)).toBe(false);
  });

  test("applyAnswers fills only the given tags", () => {
    const out = applyAnswers(SAMPLE, new Map([[0, "B"], [2, "keep it simple"]]));
    expect(out).toContain("[Answer]: B\n");
    expect(out).toContain("[Answer]: A\n");
    expect(out).toContain("[Answer]: keep it simple");
    expect(parseQuestions(out).every((q) => q.answered)).toBe(true);
  });
});

describe("gate panel", () => {
  test("a approves, c opens a typing box, Enter sends the changes, Esc cancels the run", () => {
    let reply: string | null | undefined;
    const approve = createGateModal("Requirements Analysis", ["ready", "file.md"], (r) => (reply = r));
    expect(handleAidlcKey(approve, { type: "char", text: "a" })).toBe("closed");
    expect(reply).toBe("approve");

    const change = createGateModal("Requirements Analysis", ["ready"], (r) => (reply = r));
    expect(handleAidlcKey(change, { type: "char", text: "c" })).toBe("open");
    expect(change.typing).toBe(true);
    for (const ch of "shorter") handleAidlcKey(change, { type: "char", text: ch });
    handleAidlcKey(change, { type: "backspace" });
    expect(strip(buildAidlcBox(change, 100).lines.join("\n"))).toContain("Changes: shorte");
    expect(handleAidlcKey(change, { type: "enter" })).toBe("closed");
    expect(reply).toBe("shorte");

    const empty = createGateModal("x", ["ready"], (r) => (reply = r));
    handleAidlcKey(empty, { type: "down" });
    handleAidlcKey(empty, { type: "enter" });
    expect(handleAidlcKey(empty, { type: "enter" })).toBe("open");
    handleAidlcKey(empty, { type: "escape" });
    expect(empty.typing).toBe(false);
    expect(handleAidlcKey(empty, { type: "escape" })).toBe("closed");
    expect(reply).toBeNull();
  });

  test("box has two clickable choices that follow the selection", () => {
    const modal = createGateModal("Stage", ["ready"], () => undefined);
    const box = buildAidlcBox(modal, 100);
    expect(box.hits!.map((h) => h.index)).toEqual([0, 1]);
    expect(strip(box.lines.join("\n"))).toContain("Approve and continue");
    expect(box.title).toBe("AI-DLC · Stage");
    modal.selectedIdx = 1;
    expect(buildAidlcBox(modal, 100).lines[box.hits![1]!.line]).toContain("❯");
  });
});

describe("questions panel", () => {
  test("letters answer, Other and free text use the typing box, the file answers are returned", () => {
    let result: { reply: string | null; answers?: Map<number, string> } | undefined;
    const open = openQuestions(SAMPLE);
    const modal = createQuestionsModal("Requirements Analysis", "q.md", open, (reply, answers) => (result = { reply, answers }));
    expect(strip(buildAidlcBox(modal, 100).lines.join("\n"))).toContain("Question 1 of 2");

    handleAidlcKey(modal, { type: "char", text: "x" });
    expect(modal.typing).toBe(true);
    for (const ch of "linear") handleAidlcKey(modal, { type: "char", text: ch });
    expect(handleAidlcKey(modal, { type: "enter" })).toBe("open");
    expect(modal.qIdx).toBe(1);
    expect(modal.typing).toBe(true);

    for (const ch of "no") handleAidlcKey(modal, { type: "char", text: ch });
    expect(handleAidlcKey(modal, { type: "enter" })).toBe("closed");
    expect(result!.reply).toBe("done");
    expect([...result!.answers!]).toEqual([[0, "X: linear"], [2, "no"]]);
  });

  test("arrows plus Enter pick an option, left goes back, Esc cancels", () => {
    let result: { reply: string | null; answers?: Map<number, string> } | undefined;
    const modal = createQuestionsModal("S", "q.md", openQuestions(SAMPLE).slice(0, 1), (reply, answers) => (result = { reply, answers }));
    handleAidlcKey(modal, { type: "down" });
    handleAidlcKey(modal, { type: "up" });
    handleAidlcKey(modal, { type: "down" });
    expect(handleAidlcKey(modal, { type: "enter" })).toBe("closed");
    expect(result!.answers!.get(0)).toBe("B");

    const again = createQuestionsModal("S", "q.md", parseQuestions(SAMPLE).slice(0, 2), (reply) => (result = { reply }));
    handleAidlcKey(again, { type: "char", text: "a" });
    expect(again.qIdx).toBe(1);
    handleAidlcKey(again, { type: "left" });
    expect(again.qIdx).toBe(0);
    expect(handleAidlcKey(again, { type: "escape" })).toBe("closed");
    expect(result!.reply).toBeNull();
  });

  test("Esc on a free-text question cancels the run", () => {
    let reply: string | null | undefined;
    const modal = createQuestionsModal("S", "q.md", parseQuestions(SAMPLE).slice(2), (r) => (reply = r));
    expect(modal.typing).toBe(true);
    expect(handleAidlcKey(modal, { type: "escape" })).toBe("closed");
    expect(reply).toBeNull();
  });

  test("option rows are clickable", () => {
    const modal = createQuestionsModal("S", "q.md", openQuestions(SAMPLE), () => undefined);
    const box = buildAidlcBox(modal, 100);
    expect(box.hits!.map((h) => h.index)).toEqual([0, 1, 2]);
    expect(strip(box.lines[box.hits![1]!.line]!)).toContain("B) Exponential backoff");
  });
});
