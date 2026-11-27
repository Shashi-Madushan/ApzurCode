import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function patternToRegex(pattern: string, anchored: boolean): RegExp {
  let out = anchored ? "^" : "(?:^|/)";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += pattern[i + 2] === "/" ? 3 : 2;
      } else {
        out += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i++;
    } else if (".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  out += "(?:$|/)";
  return new RegExp(out);
}

function parseIgnoreFile(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    let negated = false;
    let body = line;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1);
    }

    let dirOnly = false;
    if (body.endsWith("/")) {
      dirOnly = true;
      body = body.slice(0, -1);
    }

    let anchored = false;
    if (body.startsWith("/")) {
      anchored = true;
      body = body.slice(1);
    } else if (body.includes("/")) {
      anchored = true;
    }

    if (!body) continue;
    rules.push({
      negated,
      dirOnly,
      anchored,
      regex: patternToRegex(body, anchored),
    });
  }
  return rules;
}

function findGitRoot(startDir: string): string | null {
  let cur = resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export type IgnoreMatcher = (relPath: string, isDir: boolean) => boolean;

/**
 * Builds a matcher backed by `.gitignore` (and optional `.apzurignore`) in `rootDir`
 * (plus repo root `.gitignore` when inside a subdirectory). Always ignores `.git`.
 */
export function createIgnoreMatcher(rootDir: string): IgnoreMatcher {
  const resolvedRoot = resolve(rootDir);
  const rules: IgnoreRule[] = [];

  const candidateFiles: string[] = [];
  const gitRoot = findGitRoot(resolvedRoot);
  if (gitRoot && gitRoot !== resolvedRoot) {
    candidateFiles.push(join(gitRoot, ".gitignore"));
  }
  candidateFiles.push(join(resolvedRoot, ".gitignore"));
  candidateFiles.push(join(resolvedRoot, ".apzurignore"));
  candidateFiles.push(join(resolvedRoot, ".forgeignore"));

  let loadedAnyFile = false;
  for (const file of candidateFiles) {
    if (existsSync(file)) {
      try {
        rules.push(...parseIgnoreFile(readFileSync(file, "utf8")));
        loadedAnyFile = true;
      } catch {
        // ignore unreadable ignore files
      }
    }
  }

  // Fallback defaults only if no .gitignore/.apzurignore exists at all
  if (!loadedAnyFile) {
    rules.push(...parseIgnoreFile("node_modules/\n.DS_Store\n.apzur/\n.forge/\n"));
  }

  return (relPath: string, isDir: boolean): boolean => {
    const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) return false;
    if (clean === ".git" || clean.startsWith(".git/") || clean.includes("/.git/")) {
      return true;
    }

    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir && !clean.includes("/")) continue;
      if (rule.regex.test(clean)) {
        if (rule.dirOnly && !isDir) {
          // Match files inside an ignored directory
          const dirPrefix = clean.slice(0, clean.lastIndexOf("/"));
          if (!dirPrefix || !rule.regex.test(dirPrefix)) continue;
        }
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}
