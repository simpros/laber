import { t, Validator } from "elysia";
import { InputError } from "../../../libs/errors";
import { formatValidationIssue } from "../../../libs/schemas";
import { isValidContainerPath } from "../archive";

const DOCKER_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.-]*$";

export const containerName = t.String({
  minLength: 1,
  pattern: DOCKER_NAME_PATTERN,
});

export const volumeName = containerName;

export const containerPath = t.Refine(
  t.String({ minLength: 1 }),
  isValidContainerPath,
  () => "Path must be an absolute path without . or .. segments"
);

export const containerPathList = t.Array(containerPath, {
  minItems: 1,
});

export const optionalContainerPathList = t.Optional(
  t.Array(containerPath, { default: [] })
);

export const containerNameList = t.Optional(
  t.Array(containerName, { default: [] })
);

export const argvList = t.Array(
  t.String({
    minLength: 1,
    pattern: "^[^\\u0000]+$",
  }),
  { minItems: 1 }
);

export const helperImage = t.String({
  minLength: 1,
  default: "alpine:3",
  pattern: "^[A-Za-z0-9][A-Za-z0-9._/:@-]*$",
});

export const userName = t.String({
  pattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_.-]+)?$",
});

export function parseRecipeConfig(
  schema: ReturnType<typeof t.Object>,
  input: unknown,
  recipeKind: string
): unknown {
  const validator = Validator.create(schema);
  if (!validator.Check(input as never)) {
    const issue = validator.Errors(input)[0];
    throw new InputError(
      `Invalid config for recipe "${recipeKind}": ${formatValidationIssue(issue)}`
    );
  }
  return validator.FromSync(input as never);
}
