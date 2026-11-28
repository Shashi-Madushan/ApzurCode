import { reportCorruptFile } from "../core/problems.ts";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir, getCredentialsPath } from "./paths.ts";

type CredentialMap = Record<string, string | string[]>;

export type CredentialSource = "env" | "saved" | "none";

function readCredentials(): CredentialMap {
  const path = getCredentialsPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CredentialMap;
  } catch (err) {
    reportCorruptFile("credentials", path, err, "Saved API keys are not loaded; add them again.");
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

function splitKeys(value: string): string[] {
  return value
    .split(/[,\s]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

export function addCredential(providerId: string, apiKey: string): void {
  const path = getCredentialsPath();
  ensureDir(dirname(path));
  const current = readCredentials();
  const existing = current[providerId];
  const list = Array.isArray(existing) ? existing : existing ? [existing] : [];
  const key = apiKey.trim();
  if (!key || list.includes(key)) return;
  current[providerId] = [...list, key];
  writeFileSync(path, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

export function resolveApiKeys(providerId: string, envVar?: string): string[] {
  if (envVar && process.env[envVar]) {
    const keys = splitKeys(process.env[envVar]!);
    if (keys.length > 0) return keys;
  }
  const stored = readCredentials()[providerId];
  if (Array.isArray(stored)) return stored.filter(Boolean);
  return stored ? [stored] : [];
}

export function resolveApiKey(providerId: string, envVar?: string): string | undefined {
  return resolveApiKeys(providerId, envVar)[0];
}

export function hasApiKey(providerId: string, envVar?: string): boolean {
  return resolveApiKeys(providerId, envVar).length > 0;
}

export function getCredentialSource(providerId: string, envVar?: string): CredentialSource {
  if (envVar && process.env[envVar]) return "env";
  return resolveApiKeys(providerId).length > 0 ? "saved" : "none";
}
