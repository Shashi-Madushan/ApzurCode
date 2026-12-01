/** The one-line progress log kept per thread under `## Recent work` in the project memory. */
import { changedFiles, flat, threadTag, type Thread } from "./threads.ts";

const SENTENCE_CHARS = 140;
const NOTE_CHARS = 300;
const FILES_SHOWN = 3;
const FILE_CHARS = 40;

export type TurnOutcome = "finished" | "stopped" | "failed";

/** The short thread tag a line ends with, such as `(t:abcd1234)`. */
export function progressMarker(threadId: string): string {
  return `(t:${threadTag(threadId)})`;
}

/** The first sentence of `text`, without markup, cut to `max` characters. */
export function firstSentence(text: string, max: number): string {
  const body = text.trim().replace(/^[\s#*>\-`]+/, "");
  const paragraph = (body.split("\n\n")[0] ?? "").replace(/\n/g, " ").replace(/[*`]/g, "");
  const chars = Array.from(paragraph);
  let end = chars.length;
  for (let i = 0; i < chars.length; i++) {
    if (".!?".includes(chars[i]!) && (i + 1 >= chars.length || /\s/.test(chars[i + 1]!))) {
      end = i;
      break;
    }
  }
  return flat(chars.slice(0, end).join("").trim().replace(/[.!?:;, ]+$/, ""), max);
}

function shortFile(path: string): string {
  const chars = Array.from(path);
  return chars.length <= FILE_CHARS ? path : `…${chars.slice(chars.length - FILE_CHARS + 1).join("")}`;
}

/** The progress line for a thread, at most 300 characters so the memory writer keeps it whole. */
export function progressLine(thread: Thread, root: string, answer: string, outcome: TurnOutcome, checks: boolean | null, now: number): string {
  const files = changedFiles(thread, root);
  const shown = files.length === 0 ? "none" : files.slice(0, FILES_SHOWN).map(shortFile).join(", ") + (files.length > FILES_SHOWN ? ` +${files.length - FILES_SHOWN}` : "");
  const checked = checks === true ? "passed" : checks === false ? "failed" : "not run";
  const title = flat(thread.title, 60).replace(/"/g, "'");
  const head = `${new Date(now).toISOString().slice(0, 10)} "${title}": `;
  const tail = `. Files: ${shown}. Checks: ${checked}. ${progressMarker(thread.id)}`;
  const budget = Math.min(SENTENCE_CHARS, Math.max(0, NOTE_CHARS - (Array.from(head).length + Array.from(tail).length)));
  const sentence = firstSentence(answer, budget) || { finished: "Finished without a summary", stopped: "Stopped before finishing", failed: "Failed before finishing" }[outcome];
  return `${head}${sentence}${tail}`;
}
