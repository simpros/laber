import * as v from "valibot";
import { ValidationError } from "../../errors";
import { assertContainerPath } from "../archive";

function isValidContainerPath(value: string): boolean {
  try {
    assertContainerPath(value, "Path");
    return true;
  } catch {
    return false;
  }
}

export function containerName(label = "Container") {
  return v.pipe(
    v.string(),
    v.nonEmpty(`${label} must not be empty`),
    v.regex(
      /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
      `${label} must be a container name (letters, digits, _, ., -)`
    )
  );
}

export function containerPath(label = "Path") {
  return v.pipe(
    v.string(),
    v.nonEmpty(`${label} must not be empty`),
    v.check(
      isValidContainerPath,
      `${label} must be an absolute path without . or .. segments`
    ),
    v.transform((raw) => assertContainerPath(raw, label))
  );
}

export function containerPathList(
  label: string,
  options: { optional?: boolean } = {}
) {
  const items = v.array(containerPath(label));
  if (options.optional) return v.optional(items, () => []);
  return v.pipe(
    items,
    v.minLength(1, `At least one ${label} is required`)
  );
}

export function containerNameList(label = "Container") {
  return v.optional(v.array(containerName(label)), () => []);
}

export function argvList() {
  return v.pipe(
    v.array(
      v.pipe(
        v.string(),
        v.nonEmpty("Arguments must not be empty"),
        v.check(
          (arg) => !arg.includes("\0"),
          "Arguments must not contain NUL"
        )
      )
    ),
    v.minLength(1, "At least one command argument is required")
  );
}

export function volumeName() {
  return v.pipe(
    v.string(),
    v.nonEmpty("Volume must not be empty"),
    v.regex(
      /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
      "Volume must be a Docker volume name (letters, digits, _, ., -)"
    )
  );
}

export function helperImage() {
  return v.pipe(
    v.string(),
    v.nonEmpty("Helper image must not be empty"),
    v.regex(
      /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/,
      "Helper image must be a Docker image reference"
    )
  );
}

export function userName() {
  return v.pipe(
    v.string(),
    v.regex(
      /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_.-]+)?$/,
      "User must be user or user:group"
    )
  );
}

export function parseRecipeConfig<TSchema extends v.GenericSchema>(
  schema: TSchema,
  input: unknown,
  recipeKind: string
): v.InferOutput<TSchema> {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw new ValidationError(
      `Config for recipe "${recipeKind}" must be a JSON object`
    );
  }
  const result = v.safeParse(schema, input);
  if (!result.success) {
    const issue = result.issues[0];
    const path = issue?.path
      ?.map((p) => p.key)
      .filter((key) => typeof key === "string" || typeof key === "number")
      .join(".");
    const where = path ? `${path}: ` : "";
    throw new ValidationError(
      `Invalid config for recipe "${recipeKind}": ${where}${issue?.message ?? "invalid value"}`
    );
  }
  return result.output;
}
