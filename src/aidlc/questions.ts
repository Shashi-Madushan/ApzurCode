export interface QuestionOption {
  letter: string;
  text: string;
}

export interface Question {
  ordinal: number;
  title: string;
  options: QuestionOption[];
  answered: boolean;
}

export function parseQuestions(text: string): Question[] {
  const out: Question[] = [];
  let last = 0;
  let ordinal = 0;
  for (const tag of text.matchAll(/^\[Answer\]:[ \t]*(.*)$/gm)) {
    const segment = text.slice(last, tag.index);
    last = tag.index! + tag[0].length;
    const lines = segment.split("\n");
    const heading = lines.map((l) => /^#{1,6}\s/.test(l)).lastIndexOf(true);
    const body = lines.slice(heading + 1);
    const firstOption = body.findIndex((l) => /^[A-Z]\)\s+\S/.test(l));
    const titleLines = (firstOption === -1 ? body : body.slice(0, firstOption)).map((l) => l.trim()).filter(Boolean);
    const options = body
      .map((l) => /^([A-Z])\)\s+(.+?)\s*$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ letter: m[1]!, text: m[2]! }));
    out.push({ ordinal: ordinal++, title: titleLines.join(" ") || "Answer", options, answered: tag[1]!.trim().length > 0 });
  }
  return out;
}

export function openQuestions(text: string): Question[] {
  return parseQuestions(text).filter((q) => !q.answered);
}

export function applyAnswers(text: string, answers: Map<number, string>): string {
  let ordinal = 0;
  return text.replace(/^\[Answer\]:[ \t]*(.*)$/gm, (line) => {
    const answer = answers.get(ordinal++);
    return answer === undefined ? line : `[Answer]: ${answer}`;
  });
}

export function isOtherOption(option: QuestionOption): boolean {
  return /^other\b/i.test(option.text);
}
