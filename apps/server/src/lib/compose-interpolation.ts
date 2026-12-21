import { db, coreConfig, stackEnvVars } from "@laber/db";
import { eq } from "drizzle-orm";
import { ValidationError } from "./errors";

export type StackEnvRow = { key: string; value: string };

async function getConfiguredRootDomain(): Promise<string | undefined> {
  const [row] = await db
    .select({ value: coreConfig.value })
    .from(coreConfig)
    .where(eq(coreConfig.key, "ROOT_DOMAIN"))
    .limit(1);
  const value = row?.value.trim();
  return value ? value : undefined;
}

export function buildStackInterpolationEnv(
  envRows: readonly StackEnvRow[],
  rootDomain?: string
): Record<string, string> {
  const env: Record<string, string> = {};
  if (rootDomain) env.ROOT_DOMAIN = rootDomain;
  for (const row of envRows) env[row.key] = row.value;
  return env;
}

export async function resolveStackInterpolationEnv(
  stack: { id: string },
  envRows?: readonly StackEnvRow[]
): Promise<Record<string, string>> {
  const [rows, rootDomain] = await Promise.all([
    envRows
      ? Promise.resolve(envRows)
      : db
          .select({ key: stackEnvVars.key, value: stackEnvVars.value })
          .from(stackEnvVars)
          .where(eq(stackEnvVars.stackId, stack.id)),
    getConfiguredRootDomain(),
  ]);
  return buildStackInterpolationEnv(rows, rootDomain);
}

function findClosingBrace(input: string, start: number): number {
  let depth = 1;
  for (let i = start; i < input.length; i++) {
    if (input[i] === "$" && input[i + 1] === "{") {
      depth++;
      i++;
      continue;
    }
    if (input[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export type InterpolationOptions = {
  onRequiredMissing?: "throw" | "empty";
};

function applyParameter(
  name: string,
  operator: string,
  argument: string,
  value: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  options?: InterpolationOptions
): string {
  const unset = value === undefined;
  const empty = unset || value === "";
  const substitute = (raw: string) =>
    interpolateComposeString(raw, env, options);
  const missing = () => options?.onRequiredMissing === "empty";
  switch (operator) {
    case "":
      return value ?? "";
    case ":-":
      return empty ? substitute(argument) : value;
    case "-":
      return unset ? substitute(argument) : value;
    case ":?":
      if (empty) {
        if (missing()) return "";
        throw new ValidationError(
          `Required variable ${name} is missing a value: ${substitute(argument)}`
        );
      }
      return value;
    case "?":
      if (unset) {
        if (missing()) return "";
        throw new ValidationError(
          `Required variable ${name} is missing a value: ${substitute(argument)}`
        );
      }
      return value;
    case ":+":
      return empty ? "" : substitute(argument);
    case "+":
      return unset ? "" : substitute(argument);
    default:
      return "";
  }
}

export function interpolateComposeString(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
  options?: InterpolationOptions
): string {
  let output = "";
  for (let i = 0; i < input.length;) {
    const ch = input[i];
    if (ch !== "$") {
      output += ch;
      i++;
      continue;
    }
    const next = input[i + 1];
    if (next === "$") {
      output += "$";
      i += 2;
      continue;
    }
    if (next === "{") {
      const close = findClosingBrace(input, i + 2);
      if (close === -1) {
        output += "$";
        i++;
        continue;
      }
      const expression = input.slice(i + 2, close);
      const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression);
      if (!nameMatch) {
        output += input.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      const name = nameMatch[0];
      const rest = expression.slice(name.length);
      const operatorMatch = /^(?::[-?+]|[-?+])/.exec(rest);
      if (rest !== "" && !operatorMatch) {
        output += input.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      const operator = operatorMatch?.[0] ?? "";
      const argument = rest.slice(operator.length);
      output += applyParameter(
        name,
        operator,
        argument,
        env[name],
        env,
        options
      );
      i = close + 1;
      continue;
    }
    const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i + 1));
    if (nameMatch) {
      const name = nameMatch[0];
      output += env[name] ?? "";
      i += 1 + name.length;
      continue;
    }
    output += "$";
    i++;
  }
  return output;
}
