import { ActionFailedError } from "./errors";

type ResolvedService = { image?: string; build?: unknown };

function withTag(image: string): string {
  return /[:@][^/]*$/.test(image) ? image : `${image}:latest`;
}

function resolvedServices(
  configJson: string
): [string, ResolvedService][] {
  try {
    const config = JSON.parse(configJson) as {
      services?: Record<string, ResolvedService> | null;
    };
    return Object.entries(config.services ?? {});
  } catch {
    // The parser error can quote the config, which contains resolved secrets.
    throw new ActionFailedError(
      "Could not read the resolved compose configuration"
    );
  }
}

// Takes the output of `docker compose config`, because merge keys and extends
// can hide a build from the raw file.
export function imageCommands(
  configJson: string,
  options: { projectName: string; rebuild: boolean }
): string[][] {
  const services = resolvedServices(configJson);
  const built = services.filter(([, service]) => service.build);
  const builtImages = new Set(
    built.map(([name, { image }]) =>
      withTag(image ?? `${options.projectName}-${name}`)
    )
  );
  // --ignore-buildable still pulls for a service that only names an image
  // which another service builds.
  const pulled = services.filter(
    ([, { build, image }]) =>
      build || !image || !builtImages.has(withTag(image))
  );
  const names =
    pulled.length < services.length ? pulled.map(([name]) => name) : [];
  const commands = [["pull", "--ignore-buildable", ...names]];
  if (options.rebuild && built.length > 0) commands.push(["build"]);
  return commands;
}
