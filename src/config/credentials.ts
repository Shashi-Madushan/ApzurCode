import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir, getCredentialsPath } from "./paths.ts";

type CredentialMap = Record<string, string>;

export type CredentialSource = "env" | "saved" | "none";

function readCredentials(): CredentialMap {
  const path = getCredentialsPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CredentialMap;
  } catch {
    return {};
  }
}

export function saveCredential(providerId: string, apiKey: string): void {
  const path = getCredentialsPath();
  ensureDir(dirname(path));
  const current = readCredentials();
  current[providerId] = apiKey.trim();
  writeFileSync(path, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Ignore on platforms that do not support POSIX chmod
  }
}

export function deleteCredential(providerId: string): void {
  const path = getCredentialsPath();
  if (!existsSync(path)) return;
  const current = readCredentials();
  delete current[providerId];
  writeFileSync(path, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

export function resolveApiKey(providerId: string, envVar?: string): string | undefined {
  if (envVar && process.env[envVar]) {
    return process.env[envVar];
  }
  const stored = readCredentials();
  return stored[providerId];
}

export function hasApiKey(providerId: string, envVar?: string): boolean {
  return Boolean(resolveApiKey(providerId, envVar));
}

export function getCredentialSource(providerId: string, envVar?: string): CredentialSource {
  if (envVar && process.env[envVar]) return "env";
  const stored = readCredentials();
  if (stored[providerId]) return "saved";
  return "none";
}
