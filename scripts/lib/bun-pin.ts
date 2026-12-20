export interface VersionFinding {
  file: string;
  detail: string;
}

export interface CheckedFile {
  path: string;
  text: string;
}

export function readPin(manifest: unknown): string {
  const packageManager =
    typeof manifest === "object" && manifest !== null
      ? (manifest as { packageManager?: unknown }).packageManager
      : undefined;
  const pin =
    typeof packageManager === "string"
      ? packageManager.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1]
      : undefined;
  if (!pin) throw new Error("packageManager must pin bun@x.y.z");
  return pin;
}

export function catalogEntry(
  manifest: unknown,
  name: string
): string | undefined {
  const workspaces =
    typeof manifest === "object" && manifest !== null
      ? (manifest as { workspaces?: unknown }).workspaces
      : undefined;
  const catalog =
    typeof workspaces === "object" &&
    workspaces !== null &&
    "catalog" in workspaces
      ? (workspaces as { catalog?: unknown }).catalog
      : undefined;
  const entry =
    typeof catalog === "object" && catalog !== null
      ? (catalog as Record<string, unknown>)[name]
      : undefined;
  return typeof entry === "string" ? entry : undefined;
}

const DOCKER_ARG_PATTERN = /^ARG BUN_VERSION\s*$/m;
const DOCKER_FROM_LITERAL = /FROM oven\/bun:\d+\.\d+\.\d+-/;
const DOCKER_DISTROLESS_FROM =
  /FROM\s+oven\/bun:\$\{BUN_VERSION\}-distroless(?:@(sha256:[0-9a-f]{64}))?\b/;
const CI_PIN_PATTERN = /bun-version:\s*["']?\d/;

// Docker Hub manifest-list digest for oven/bun:<version>-distroless.
const BUN_DISTROLESS_DIGESTS: Record<string, string> = {
  "1.5.0":
    "sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2",
};

export function checkBunVersions(
  files: CheckedFile[],
  pin: string,
  catalogBun: string | undefined
): VersionFinding[] {
  const findings: VersionFinding[] = [];
  for (const { path, text } of files) {
    if (path.endsWith("Dockerfile")) {
      if (!DOCKER_ARG_PATTERN.test(text)) {
        findings.push({ file: path, detail: "missing 'ARG BUN_VERSION'" });
      }
      const literal = text.match(DOCKER_FROM_LITERAL)?.[0];
      if (literal) {
        findings.push({
          file: path,
          detail: `hardcoded base image '${literal}'`,
        });
      }
      const distroless = text.match(DOCKER_DISTROLESS_FROM);
      if (distroless) {
        const digest = distroless[1];
        const expected = BUN_DISTROLESS_DIGESTS[pin];
        if (!digest) {
          findings.push({
            file: path,
            detail: "distroless runtime image is not digest-pinned",
          });
        } else if (!expected) {
          findings.push({
            file: path,
            detail: `no distroless digest recorded for Bun ${pin}`,
          });
        } else if (digest !== expected) {
          findings.push({
            file: path,
            detail: `distroless digest ${digest} does not match Bun ${pin} (${expected})`,
          });
        }
      }
    } else if (CI_PIN_PATTERN.test(text)) {
      findings.push({ file: path, detail: "hardcoded bun-version pin" });
    }
  }
  if (catalogBun === undefined) {
    findings.push({
      file: "package.json",
      detail: "no @types/bun catalog entry",
    });
  } else if (catalogBun !== pin) {
    findings.push({
      file: "package.json",
      detail: `@types/bun catalog is ${catalogBun}, pin is ${pin}`,
    });
  }
  return findings;
}
