import { t } from "elysia";

export const idSchema = t.String({ pattern: "^[A-Za-z0-9_-]{21}$" });
export const idParams = t.Object(
  { id: idSchema },
  { additionalProperties: true }
);

export const STACK_NAME_PATTERN =
  "^(?!\\.{1,2}$)(?!.*%2[fF])(?!.*%5[cC])[^/\\\\\\u0000-\\u001f\\u007f]+$";
export const stackNameSchema = t.String({
  minLength: 1,
  pattern: STACK_NAME_PATTERN,
});
export const stackNameParams = t.Object(
  { name: stackNameSchema },
  { additionalProperties: true }
);

export function formatValidationIssue(
  issue: { instancePath?: string; message?: string } | undefined,
  fallback = "invalid value"
): string {
  const path = issue?.instancePath
    ? issue.instancePath.replace(/^\//, "").replaceAll("/", ".")
    : "";
  return `${path ? `${path}: ` : ""}${issue?.message ?? fallback}`;
}
