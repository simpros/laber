import { ValidationError } from "./errors";

export function assertValidEnvKey(key: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new ValidationError(
      `Invalid environment variable key: ${JSON.stringify(key)}`
    );
  }
}

export function escapeEnvValue(value: string): string {
  if (!/[\s#"'\\$]/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}

export function serializeEnvFile(envVars: Record<string, string>): string {
  for (const key of Object.keys(envVars)) {
    assertValidEnvKey(key);
  }
  return Object.entries(envVars)
    .map(([k, v]) => `${k}=${escapeEnvValue(v)}`)
    .join("\n");
}
