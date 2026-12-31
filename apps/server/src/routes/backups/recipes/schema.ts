import { t, Validator } from "elysia";
import { InputError } from "../../../libs/errors";

const CONTAINER_PATH_PATTERN =
  "/(?!(?:[^/]+/)*\\.{1,2}(?:/|$))(?![\\s\\S]*[\\\\\\0])[^/]+(?:/[^/]+)*$";

export function containerName(label = "Container") {
  void label;
  return t.String({
    minLength: 1,
    pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
  });
}

export function containerPath(label = "Path") {
  void label;
  return t.String({
    minLength: 1,
    pattern: `^${CONTAINER_PATH_PATTERN}`,
  });
}

export function containerPathList(label: string) {
  return t.Array(containerPath(label), { minItems: 1 });
}

export function optionalContainerPathList(label: string) {
  return t.Optional(t.Array(containerPath(label), { default: [] }));
}

export function containerNameList(label = "Container") {
  return t.Optional(t.Array(containerName(label), { default: [] }));
}

export function argvList() {
  return t.Array(
    t.String({
      minLength: 1,
      pattern: "^[^\\u0000]+$",
    }),
    { minItems: 1 }
  );
}

export function volumeName() {
  return t.String({
    minLength: 1,
    pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
  });
}

export function helperImage(options: { default?: string } = {}) {
  return t.String({
    minLength: 1,
    default: options.default,
    pattern: "^[A-Za-z0-9][A-Za-z0-9._/:@-]*$",
  });
}

export function userName() {
  return t.String({
    pattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_.-]+)?$",
  });
}

export function parseRecipeConfig(
  schema: ReturnType<typeof t.Object>,
  input: unknown,
  recipeKind: string
): unknown {
  const validator = Validator.create(schema);
  if (!validator.Check(input as never)) {
    const issue = validator.Errors(input)[0];
    const path = issue?.instancePath
      ? issue.instancePath.replace(/^\//, "").replaceAll("/", ".")
      : "";
    const where = path ? `${path}: ` : "";
    throw new InputError(
      `Invalid config for recipe "${recipeKind}": ${where}${issue?.message ?? "invalid value"}`
    );
  }
  return validator.FromSync(input as never);
}
