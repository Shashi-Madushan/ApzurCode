const SECRET_ENV = /(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|_KEY$|_KEY_ID$|COOKIE|DATABASE_URL|_DSN$)/i;
const PASSTHROUGH = new Set(["SSH_AUTH_SOCK"]);

export function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (PASSTHROUGH.has(key) || !SECRET_ENV.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}
