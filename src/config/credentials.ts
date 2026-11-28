import { readJsonOr, updateJsonFile } from "./json-store.ts";
import { existsSync } from "node:fs";
import { getCredentialsPath } from "./paths.ts";

type CredentialMap = Record<string, string | string[]>;

export type CredentialSource = "env" | "saved" | "none";

const CREDENTIAL_OPTS = { scope: "credentials", effect: "Saved API keys are not loaded; add them again.", mode: 0o600 };

function readCredentials(): CredentialMap {
  return readJsonOr<CredentialMap>(getCredentialsPath(), {}, CREDENTIAL_OPTS.scope, CREDENTIAL_OPTS.effect);
}

function changeCredentials(change: (current: CredentialMap) => CredentialMap): void {
  updateJsonFile<CredentialMap>(getCredentialsPath(), change, { fallback: {}, ...CREDENTIAL_OPTS });
}

export function saveCredential(providerId: string, apiKey: string): void {
  changeCredentials((current) => ({ ...current, [providerId]: apiKey.trim() }));
}

export function deleteCredential(providerId: string): void {
  if (!existsSync(getCredentialsPath())) return;
  changeCredentials((current) => {
    const { [providerId]: _removed, ...rest } = current;
    return rest;
  });
}

function splitKeys(value: string): string[] {
  return value
    .split(/[,\s]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

export function addCredential(providerId: string, apiKey: string): void {
  const key = apiKey.trim();
  if (!key) return;
  changeCredentials((current) => {
    const existing = current[providerId];
    const list = Array.isArray(existing) ? existing : existing ? [existing] : [];
    return list.includes(key) ? current : { ...current, [providerId]: [...list, key] };
  });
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
