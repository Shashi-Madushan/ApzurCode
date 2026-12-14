import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ToolDefinition } from "./types.ts";

const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;
const PRIVATE_HOST =
  /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1?\]?|\[?f[cd][0-9a-f]{2}:.*)$/i;

/** Expand a valid IPv6 address to its eight 16-bit groups, including a dotted IPv4 tail. */
function expandIpv6(address: string): number[] {
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) =>
    `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`
  );
  const groups = (part: string | undefined) => (part ? part.split(":").map((h) => parseInt(h, 16)) : []);
  const [left, right] = hex.split("::");
  const head = groups(left);
  const tail = groups(right);
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

export function isPublicIp(address: string): boolean {
  const clean = address.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const family = isIP(clean);
  if (family === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return false; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
    if (a >= 224) return false; // Multicast & reserved
    return true;
  }
  if (family === 6) {
    const g = expandIpv6(clean);
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    // Addresses that embed an IPv4 address are only as public as that address.
    const zeroPrefix = g.slice(0, 5).every((n) => n === 0);
    if (zeroPrefix && (g[5] === 0xffff || g[5] === 0)) return isPublicIp(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d, ::a.b.c.d, ::1, ::
    if (g[0] === 0x64 && g[1] === 0xff9b) return g.slice(2, 6).every((n) => n === 0) && isPublicIp(v4(g[6]!, g[7]!)); // NAT64
    if (g[0] === 0x2002) return isPublicIp(v4(g[1]!, g[2]!)); // 6to4
    if ((g[0]! & 0xffc0) === 0xfe80) return false; // Link-local fe80::/10
    if ((g[0]! & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
    if ((g[0]! & 0xff00) === 0xff00) return false; // Multicast
    return true;
  }
  return false;
}

async function checkUrl(raw: string): Promise<URL | string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `Error: invalid URL "${raw}".`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Error: only http and https URLs are allowed.";
  if (PRIVATE_HOST.test(url.hostname)) return `Error: refusing to fetch private or local address ${url.hostname}.`;

  // DNS-resolution SSRF guard: verify every resolved A/AAAA record is a public IP before connecting.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (!isPublicIp(host)) return `Error: SSRF blocked: "${host}" is a non-public IP.`;
    return url;
  }
  try {
    const records = await lookup(host, { all: true });
    for (const rec of records) {
      if (!isPublicIp(rec.address)) {
        return `Error: SSRF blocked: "${host}" resolves to non-public IP ${rec.address}.`;
      }
    }
  } catch (err) {
    return `Error: could not resolve host "${host}": ${(err as Error).message}`;
  }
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
    let current = await checkUrl(String(args.url ?? ""));
    if (typeof current === "string") return { ok: false, output: current };

    const timeout = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([ctx.signal, timeout]);
    try {
      let res: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await fetch(current, { redirect: "manual", signal, headers: { "User-Agent": "azcode" } });
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          const next = await checkUrl(new URL(location, current).toString());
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
