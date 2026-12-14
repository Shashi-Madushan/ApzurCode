// Builds the website into site/dist with plain Bun: no packages, no framework.
//   bun site/build.ts           build and check every link and image
//   bun site/build.ts --serve   build, then serve at http://localhost:4173/ApzurCode/ as GitHub Pages would
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRAND } from "../src/config/branding.ts";
import { createDefaultConfig } from "../src/config/settings.ts";
import { CATALOG_PROVIDERS } from "../src/providers/catalog.ts";
import { PermissionEngine } from "../src/tools/permissions.ts";
import type { PermissionMode } from "../src/core/types.ts";

const SRC = join(import.meta.dir, "src");
const OUT = join(import.meta.dir, "dist");
const REPO = "https://github.com/Shashi-Madushan/ApzurCode";
// Pages use relative links. Only the 404 page and social image need to know where the site lives.
const BASE = (process.env.SITE_BASE ?? "/ApzurCode").replace(/\/$/, "");
const SITE_URL = process.env.SITE_URL?.replace(/\/$/, "");

const NAV: Array<{ group: string; pages: Array<[file: string, title: string]> }> = [
  { group: "Start", pages: [["index", "Install"], ["providers", "Providers and models"], ["tui", "Using the app"], ["headless", "Scripts and flags"]] },
  { group: "Stay in control", pages: [["permissions", "Permissions and sandbox"], ["sessions", "Sessions and rewind"], ["configuration", "Configuration"]] },
  { group: "Go further", pages: [["mcp-hooks", "MCP servers and hooks"], ["subagents", "Subagents"], ["aidlc", "AI-DLC workflow"], ["troubleshooting", "Troubleshooting"]] },
];
const PAGES = NAV.flatMap((g) => g.pages);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function svgSize(file: string): { w: number; h: number } {
  const m = /width="(\d+)" height="(\d+)"/.exec(readFileSync(file, "utf8"));
  if (!m) throw new Error(`${file} has no size`);
  return { w: Number(m[1]), h: Number(m[2]) };
}

const usedShots = new Set<string>();

/** A real screenshot, taken at the terminal width that fits: 108 columns on the landing page, 80 in the docs, 56 on phones. */
function shot(root: string, name: string, alt: string, opts: { caption?: string; eager?: boolean } = {}): string {
  const size = root === "" ? "wide" : "mid";
  usedShots.add(`${name}-${size}.svg`).add(`${name}-small.svg`);
  const wide = svgSize(join(SRC, "assets/img", `${name}-${size}.svg`));
  const small = svgSize(join(SRC, "assets/img", `${name}-small.svg`));
  const img = `${root}assets/img/${name}`;
  return (
    `<figure class="shot"><picture><source media="(max-width: 640px)" srcset="${img}-small.svg" width="${small.w}" height="${small.h}">` +
    `<img src="${img}-${size}.svg" width="${wide.w}" height="${wide.h}" alt="${esc(alt)}"${opts.eager ? "" : ' loading="lazy"'}></picture>` +
    `${opts.caption ? `<figcaption>${opts.caption}</figcaption>` : ""}</figure>`
  );
}

/** A code block drawn like the app's docked panels, with its title sitting in the border. */
function codePanel(code: string, title: string, shell: boolean): string {
  const body = esc(code.trimEnd())
    .split("\n")
    .map((l) => (shell ? l.replace(/(^|\s)(#\s.*)$/, '$1<span class="c">$2</span>') : l))
    .join("\n");
  return `<div class="panel"><span class="panel-title">${esc(title)}</span><pre tabindex="0"><code>${body}</code></pre><button class="copy" type="button" hidden>Copy</button></div>`;
}

function wordmark(): string {
  const rows = BRAND.wordmarkGrid.slice(0, 8);
  const width = Math.max(...rows.map((r) => r.trimEnd().length));
  let d = "";
  rows.forEach((row, y) => {
    for (const m of row.matchAll(/#+/g)) d += `M${m.index} ${y}h${m[0].length}v1h-${m[0].length}z`;
  });
  return `<svg class="wordmark" viewBox="0 0 ${width + 4} 8" role="img" aria-label="${BRAND.displayName}"><path class="letters" d="${d}"/><rect class="cursor" x="${width + 1}" y="2" width="3" height="6"/></svg>`;
}

/**
 * One bar per mode, as long as what that mode runs by itself, ending in the cursor where it stops to ask.
 * The lengths come from the app's own permission engine, so the picture can never disagree with the code.
 */
function modeBars(): string {
  const engine = new PermissionEngine(createDefaultConfig("/work"));
  const tool = (toolName: string, arg: string, mutating: boolean) => ({ toolName, mutating, summary: "", ruleKey: `${toolName}(${arg})` });
  const actions: Array<{ label: string; req: Parameters<PermissionEngine["evaluate"]>[0]; cmd?: string }> = [
    { label: "Read files", req: tool("read_file", "src/api.ts", false) },
    { label: "<code>npm test</code>", req: tool("bash", "npm test", true), cmd: "npm test" },
    { label: "Edit files", req: tool("edit_file", "src/api.ts", true) },
    { label: "<code>cat app.log</code>", req: tool("bash", "cat app.log", true), cmd: "cat app.log" },
    { label: "<code>npm install</code>", req: tool("bash", "npm install", true), cmd: "npm install" },
  ];
  const modes: PermissionMode[] = ["plan", "manual", "accept-edits", "auto"];
  const list = (from: number, to?: number) => actions.slice(from, to).map((a) => a.label).join(", ");
  const bars = modes.map((mode) => {
    const results = actions.map((a) => engine.evaluate(a.req, a.cmd, mode));
    const runs = results.filter((r) => r === "allow").length;
    const rest = results[runs];
    if (!rest || results.some((r, i) => r !== (i < runs ? "allow" : rest))) throw new Error(`The ${mode} mode no longer fits one bar: ${results.join(", ")}`);
    const asks = rest === "prompt";
    return `<li style="--runs:${runs}"><span class="bar${asks ? " asks" : ""}">${mode}</span><span class="rest" aria-hidden="true">${asks ? "asks first" : "blocked"}</span><span class="sr">runs without asking: ${list(0, runs)}. ${asks ? "Asks first" : "Blocked"}: ${list(runs)}.</span></li>`;
  });
  return `<div class="modes"><div class="mode-actions" aria-hidden="true">${actions.map((a) => `<span>${a.label}</span>`).join("")}</div><ul>${bars.join("")}</ul></div>`;
}

function providerTable(): string {
  const rows = CATALOG_PROVIDERS.filter((p) => p.enabled !== false)
    .map((p) => `<tr><td><code>${p.id}</code></td><td>${esc(p.name.replace(/ \(.*\)$/, ""))}</td><td>${p.local ? `No key. Runs at <code>${p.baseUrl.replace("http://", "").replace("/v1", "")}</code>` : `<code>${p.apiKeyEnv}</code>`}</td><td>${p.signupUrl ? `<a href="${p.signupUrl}">Get a key<span class="sr"> for ${p.id}</span></a>` : ""}</td></tr>`)
    .join("");
  return `<table class="providers"><thead><tr><th>Id</th><th>Provider</th><th>Key variable</th><th>Sign up</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const COUNTS: Record<string, string> = {
  providerCount: String(CATALOG_PROVIDERS.length),
  relayCount: String(CATALOG_PROVIDERS.filter((p) => p.community).length),
  version: BRAND.version,
  repo: REPO,
};

/** {{shot name | alt | caption}}, {{modes}}, {{providers}}, {{wordmark}} and plain values such as {{version}}. */
function expand(text: string, root: string): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (_, raw: string) => {
    const [head = "", alt = "", caption] = raw.split("|").map((s) => s.trim());
    const [cmd = "", arg = "", flag] = head.split(/\s+/);
    if (cmd === "shot") return shot(root, arg, alt, { caption, eager: flag === "eager" });
    if (cmd === "modes") return modeBars();
    if (cmd === "providers") return providerTable();
    if (cmd === "wordmark") return wordmark();
    if (cmd === "root") return root;
    if (cmd === "docs") return PAGES.map(([f, t]) => `<li><a href="docs/${f}.html">${t}</a><span>${docMeta(f).description}</span></li>`).join("");
    if (cmd in COUNTS) return COUNTS[cmd]!;
    throw new Error(`Unknown placeholder {{${raw}}}`);
  });
}

function docMeta(file: string): { title: string; description: string; body: string } {
  const text = readFileSync(join(SRC, "docs", `${file}.md`), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${file}.md needs a title and description at the top`);
  const meta = Object.fromEntries(m[1]!.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
  return { title: meta.title!, description: meta.description!, body: m[2]! };
}

function markdown(body: string, root: string): string {
  const blocks: string[] = [];
  const keep = (html: string) => `\n<div data-block="${blocks.push(html) - 1}"></div>\n`;
  const text = body
    .replace(/^```(\w+)(?: (.+))?\n([\s\S]*?)^```$/gm, (_, lang: string, title: string | undefined, code: string) =>
      keep(codePanel(code.replaceAll("{{repo}}", REPO), title ?? (lang === "bash" ? "Terminal" : lang === "json" ? "JSON" : "Text"), lang === "bash"))
    )
    .replace(/^\{\{[^}]+\}\}$/gm, (line) => keep(expand(line, root)));
  const html = (Bun as unknown as { markdown: { html(t: string, o: object): string } }).markdown.html(expand(text, root), { headings: { ids: true } });
  return html
    .replace(/<div data-block="(\d+)"><\/div>/g, (_, i: string) => blocks[Number(i)]!)
    .replace(/<table( class="providers")?>/g, '<div class="scroll" tabindex="0" role="region" aria-label="Table"><table$1>')
    .replace(/<\/table>(?!<\/div>)/g, "</table></div>")
    .replace(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g, '<h$1 id="$2"><a class="anchor" href="#$2">$3</a></h$1>');
}

function layout(o: { root: string; title: string; description: string; body: string; kind: "landing" | "docs"; path: string }): string {
  const social = SITE_URL
    ? `<meta property="og:url" content="${SITE_URL}/${o.path}"><meta property="og:image" content="${SITE_URL}/assets/social.png"><meta name="twitter:card" content="summary_large_image"><link rel="canonical" href="${SITE_URL}/${o.path}">`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}">
<meta name="color-scheme" content="light dark">
<meta property="og:title" content="${esc(o.title)}"><meta property="og:description" content="${esc(o.description)}"><meta property="og:type" content="website">${social}
<link rel="icon" href="${o.root}assets/icon.svg" type="image/svg+xml">
<link rel="preload" href="${o.root}assets/fonts/ibm-plex-sans.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${o.root}assets/site.css">
<script src="${o.root}assets/theme.js"></script>
<script src="${o.root}assets/site.js" defer></script>
</head>
<body class="${o.kind}">
<a class="skip" href="#main">Skip to content</a>
<header class="top">
<a class="home" href="${o.root}index.html">azcode</a>
<nav aria-label="Main"><a href="${o.root}docs/index.html"${o.kind === "docs" ? ' aria-current="true"' : ""}>Docs</a><a href="${REPO}">GitHub</a><button id="theme" type="button" hidden>Dark</button></nav>
</header>
${o.body}
<footer class="foot"><p>azcode ${BRAND.version}, made by ${BRAND.company}. Screenshots show the real app with a scripted demo model.</p><nav aria-label="Footer"><a href="${o.root}docs/index.html">Docs</a><a href="${o.root}docs/troubleshooting.html">Troubleshooting</a><a href="${REPO}">GitHub</a></nav></footer>
</body>
</html>
`;
}

function docPage(file: string): string {
  const root = "../";
  const { title, description, body } = docMeta(file);
  const html = markdown(body, root);
  const toc = [...html.matchAll(/<h2 id="([^"]+)"><a[^>]*>([\s\S]*?)<\/a><\/h2>/g)].map((m) => `<li><a href="#${m[1]}">${m[2]}</a></li>`).join("");
  const nav = NAV.map((g) => `<p>${g.group}</p><ul>${g.pages.map(([f, t]) => `<li><a href="${f}.html"${f === file ? ' aria-current="page"' : ""}>${t}</a></li>`).join("")}</ul>`).join("");
  const i = PAGES.findIndex(([f]) => f === file);
  const link = (p: [string, string] | undefined, rel: string, label: string) => (p ? `<a rel="${rel}" href="${p[0]}.html"><span>${label}</span>${p[1]}</a>` : "<span></span>");
  const main = `<div class="docs-grid">
<nav class="side" aria-label="Docs"><details><summary>Docs menu: ${PAGES[i]![1]}</summary>${nav}</details><div class="side-list">${nav}</div></nav>
<main id="main"><h1>${title}</h1><p class="lead">${description}</p>
${html}
<nav class="pager" aria-label="Next and previous page">${link(PAGES[i - 1], "prev", "Previous")}${link(PAGES[i + 1], "next", "Next")}</nav>
<p class="edit"><a href="${REPO}/blob/main/site/src/docs/${file}.md">Edit this page on GitHub</a></p></main>
<aside class="toc" aria-label="On this page"><p>On this page</p><ul>${toc}</ul></aside>
</div>`;
  return layout({ root, title: `${title} | azcode docs`, description, body: main, kind: "docs", path: `docs/${file}.html` });
}

function checkLinks(): string[] {
  const problems: string[] = [];
  const ids = new Map<string, Set<string>>();
  const pages = readdirSync(OUT, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".html") && f !== "404.html");
  for (const p of pages) ids.set(join(OUT, p), new Set([...readFileSync(join(OUT, p), "utf8").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)));
  for (const p of pages) {
    const file = join(OUT, p);
    if (readFileSync(file, "utf8").includes("{{")) problems.push(`${p}: a {{placeholder}} was not filled in`);
    for (const m of readFileSync(file, "utf8").matchAll(/\s(?:href|src|srcset)="([^"]*)"/g)) {
      const url = m[1]!;
      if (/^https?:/.test(url)) continue;
      if (url.startsWith("/")) {
        problems.push(`${p}: ${url} is not relative`);
        continue;
      }
      const [path = "", hash] = url.split("#");
      const target = path ? resolve(dirname(file), path) : file;
      if (!existsSync(target)) problems.push(`${p}: ${url} does not exist`);
      else if (hash && ids.has(target) && !ids.get(target)!.has(hash)) problems.push(`${p}: no heading "${hash}" in ${path || p}`);
    }
  }
  return problems;
}

function build(): void {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(join(OUT, "docs"), { recursive: true });
  cpSync(join(SRC, "assets"), join(OUT, "assets"), { recursive: true, filter: (from) => !from.startsWith(join(SRC, "assets/img", "/")) });
  const landing = readFileSync(join(SRC, "index.html"), "utf8").replace(/<code-panel title="([^"]+)">\n([\s\S]*?)<\/code-panel>/g, (_, title: string, code: string) => codePanel(code, title, true));
  writeFileSync(
    join(OUT, "index.html"),
    layout({
      root: "",
      title: "azcode: a coding agent for your terminal",
      description: "azcode reads your code, edits files and runs your checks from the terminal, with the model you choose. You decide what it may do without asking.",
      body: expand(landing, ""),
      kind: "landing",
      path: "",
    })
  );
  for (const [file] of PAGES) writeFileSync(join(OUT, "docs", `${file}.html`), docPage(file));
  writeFileSync(join(OUT, "404.html"), readFileSync(join(SRC, "404.html"), "utf8").replaceAll("{{base}}", BASE));
  writeFileSync(join(OUT, ".nojekyll"), "");
  mkdirSync(join(OUT, "assets/img"), { recursive: true });
  for (const name of usedShots) cpSync(join(SRC, "assets/img", name), join(OUT, "assets/img", name));
  const problems = checkLinks();
  if (problems.length > 0) {
    console.error(`Broken links:\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`Built ${PAGES.length + 1} pages in site/dist. All links and images resolve.`);
}

build();

if (process.argv.includes("--serve")) {
  const server = Bun.serve({
    port: Number(process.env.PORT ?? 4173),
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path === "/" || path === BASE) return Response.redirect(`${BASE}/`, 302);
      const file = resolve(OUT, `.${path.startsWith(`${BASE}/`) ? path.slice(BASE.length) : "/missing"}`);
      const target = Bun.file(path.endsWith("/") ? join(file, "index.html") : file);
      if (file.startsWith(OUT) && (await target.exists())) return new Response(target);
      return new Response(Bun.file(join(OUT, "404.html")), { status: 404 });
    },
  });
  console.log(`Serving http://localhost:${server.port}${BASE}/`);
}
