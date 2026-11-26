import type { ToolDefinition } from "./types.ts";

const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;
const PRIVATE_HOST =
  /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1?\]?|\[?f[cd][0-9a-f]{2}:.*)$/i;

function checkUrl(raw: string): URL | string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `Error: invalid URL "${raw}".`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Error: only http and https URLs are allowed.";
  if (PRIVATE_HOST.test(url.hostname)) return `Error: refusing to fetch private or local address ${url.hostname}.`;
  return url;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

export const webFetchTool: ToolDefinition = {
  name: "web_fetch",
  description: "Fetch a public web page or text resource and return its readable text. Read-only GET.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "http(s) URL" },
      max_chars: { type: "integer", description: "Max characters returned (default 20000)" },
    },
    required: ["url"],
  },
  async execute(args, ctx) {
    const maxChars = Math.max(500, Math.min(100_000, Number(args.max_chars ?? 20_000) || 20_000));
    let current = checkUrl(String(args.url ?? ""));
    if (typeof current === "string") return { ok: false, output: current };

    const timeout = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([ctx.signal, timeout]);
    try {
      let res: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await fetch(current, { redirect: "manual", signal, headers: { "User-Agent": "forge-cli-agent" } });
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          const next = checkUrl(new URL(location, current).toString());
          if (typeof next === "string") return { ok: false, output: next };
          current = next;
          continue;
        }
        break;
      }
      if (!res || (res.status >= 300 && res.status < 400)) return { ok: false, output: "Error: too many redirects." };
      if (!res.ok) return { ok: false, output: `Error: HTTP ${res.status} for ${current.toString()}` };

      const reader = res.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (reader) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        total += value.length;
        chunks.push(value);
        if (total >= MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const type = res.headers.get("content-type") ?? "";
      const text = /html/i.test(type) ? htmlToText(raw) : raw;
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]` : text;
      return { ok: true, output: `${current.toString()}\n\n${clipped}` };
    } catch (err) {
      return { ok: false, output: `Error fetching ${current.toString()}: ${(err as Error).message}` };
    }
  },
};
