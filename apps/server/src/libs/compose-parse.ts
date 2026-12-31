import { existsSync, readFileSync } from "fs";
import { parse } from "yaml";
import { t, Validator } from "elysia";
import type { UnwrapSchema } from "elysia";
import { errorMessage } from "@laber/logging";
import { InputError } from "./errors";
import { confineComposePath, confineSecretFile } from "./path-confinement";

const portLongSchema = t.Object({
  target: t.Union([t.String(), t.Number()]),
  published: t.Optional(t.Union([t.String(), t.Number()])),
});
const portEntrySchema = t.Union([t.String(), t.Number(), portLongSchema]);

const serviceEnvSchema = t.Union([
  t.Array(t.Unknown()),
  t.Record(t.String(), t.Unknown()),
]);

const serviceLabelsSchema = t.Union([
  t.Array(t.Unknown()),
  t.Record(t.String(), t.Unknown()),
]);

const serviceSecretsSchema = t.Array(t.String());

const composeServiceSchema = t.Object({
  image: t.Optional(t.String()),
  container_name: t.Optional(t.String()),
  ports: t.Optional(t.Array(portEntrySchema)),
  environment: t.Optional(serviceEnvSchema),
  labels: t.Optional(serviceLabelsSchema),
  secrets: t.Optional(serviceSecretsSchema),
  "<<": t.Optional(t.Unknown()),
  profiles: t.Optional(t.Unknown()),
  pull_policy: t.Optional(t.Unknown()),
  build: t.Optional(t.Unknown()),
  extends: t.Optional(t.Unknown()),
});

const networkEntrySchema = t.Object({
  external: t.Optional(
    t.Union([t.Boolean(), t.Record(t.String(), t.Unknown())])
  ),
  name: t.Optional(t.String()),
});

const secretEntrySchema = t.Object({
  file: t.Optional(t.String()),
  external: t.Optional(t.Unknown()),
});

const composeDocumentSchema = t.Object({
  services: t.Record(t.String(), composeServiceSchema),
  networks: t.Optional(t.Record(t.String(), networkEntrySchema)),
  secrets: t.Optional(t.Record(t.String(), secretEntrySchema)),
});
const composeDocumentValidator = Validator.create(composeDocumentSchema);

export type ComposeService = UnwrapSchema<typeof composeServiceSchema>;

export type ComposeDocument = UnwrapSchema<typeof composeDocumentSchema>;

export type SecretDefinition = {
  name: string;
  filePath: string;
  services: string[];
};

function extractSecrets(
  doc: ComposeDocument,
  composePath: string
): SecretDefinition[] {
  const serviceMap = new Map<string, string[]>();
  for (const [svcName, svc] of Object.entries(doc.services)) {
    const refs = svc.secrets;
    if (refs === undefined) continue;
    for (const ref of refs) {
      const acc = serviceMap.get(ref) ?? [];
      acc.push(svcName);
      serviceMap.set(ref, acc);
    }
  }

  if (!doc.secrets) {
    if (serviceMap.size > 0) {
      const [ref, svcNames] = [...serviceMap.entries()][0];
      throw new InputError(
        `Invalid compose file: service "${svcNames.join(", ")}" refers to undefined secret "${ref}"`
      );
    }
    return [];
  }

  for (const [ref, svcNames] of serviceMap) {
    if (!(ref in doc.secrets)) {
      throw new InputError(
        `Invalid compose file: service "${svcNames.join(", ")}" refers to undefined secret "${ref}"`
      );
    }
  }

  const out: SecretDefinition[] = [];
  for (const [name, def] of Object.entries(doc.secrets)) {
    const referenced = (serviceMap.get(name)?.length ?? 0) > 0;
    if (def.external === true) continue;
    const file = def.file;
    if (typeof file !== "string" || file === "") {
      if (referenced) {
        throw new InputError(
          `Invalid compose file: secret "${name}" has no "file" (only file-based secrets or explicit "external: true" are supported)`
        );
      }
      continue;
    }
    let filePath: string;
    try {
      filePath = confineSecretFile(file, composePath);
    } catch (e) {
      if (e instanceof InputError) {
        throw new InputError(
          `Invalid compose file: secret "${name}" ${e.message}`
        );
      }
      throw e;
    }
    out.push({
      name,
      filePath,
      services: serviceMap.get(name) ?? [],
    });
  }
  return out;
}

export function parseComposeDocument(
  content: string,
  composePathHint = "."
): { doc: ComposeDocument; secrets: SecretDefinition[] } {
  let parsed: unknown;
  try {
    parsed = parse(content);
  } catch (e) {
    throw new InputError(`Invalid compose file: ${errorMessage(e)}`);
  }
  if (!composeDocumentValidator.Check(parsed as never)) {
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("services" in parsed)
    ) {
      throw new InputError(
        "Invalid compose file: missing 'services' section"
      );
    }
    const detail = composeDocumentValidator
      .Errors(parsed)
      .map((issue) => {
        const path = issue.instancePath
          .replace(/^\//, "")
          .replaceAll("/", ".");
        const message = issue.message ?? "invalid value";
        return path ? `${path}: ${message}` : message;
      })
      .join("; ");
    throw new InputError(`Invalid compose file: ${detail}`);
  }
  const doc = parsed as ComposeDocument;
  const secrets = extractSecrets(doc, composePathHint);
  return { doc, secrets };
}

function readConfined(confinedPath: string): {
  raw: string;
  doc: ComposeDocument;
  secrets: SecretDefinition[];
} {
  const raw = readFileSync(confinedPath, "utf-8");
  const { doc, secrets } = parseComposeDocument(raw, confinedPath);
  return { raw, doc, secrets };
}

export function loadComposeDocument(
  composePath: string,
  options: { rootDir: string }
): {
  raw: string;
  doc: ComposeDocument;
  secrets: SecretDefinition[];
} {
  const confinedPath = confineComposePath(composePath, options.rootDir);
  return readConfined(confinedPath);
}

export function loadCompose(
  composePath: string,
  opts: { missing: "error"; errorPrefix?: string; rootDir: string }
): { raw: string; doc: ComposeDocument; secrets: SecretDefinition[] };
export function loadCompose(
  composePath: string,
  opts: { missing: "empty"; rootDir: string }
): {
  raw: string;
  doc: ComposeDocument | null;
  secrets: SecretDefinition[];
};
export function loadCompose(
  composePath: string,
  opts: {
    missing: "empty" | "error";
    errorPrefix?: string;
    rootDir: string;
  }
): {
  raw: string;
  doc: ComposeDocument | null;
  secrets: SecretDefinition[];
} {
  const confinedPath = confineComposePath(composePath, opts.rootDir);
  if (!existsSync(confinedPath)) {
    if (opts.missing === "empty")
      return { raw: "", doc: null, secrets: [] };
    throw new InputError(
      opts.errorPrefix
        ? `${opts.errorPrefix}: compose file is missing`
        : `Compose file is missing: ${composePath}`
    );
  }
  try {
    return readConfined(confinedPath);
  } catch (e) {
    if (e instanceof InputError && opts.errorPrefix) {
      throw new InputError(
        `${opts.errorPrefix}: failed to parse compose file (${e.message})`
      );
    }
    throw e;
  }
}
