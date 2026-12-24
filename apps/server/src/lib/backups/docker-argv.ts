export type DockerExecOptions = {
  container: string;
  argv: string[];
  user?: string;
};

export function buildDockerExecArgv(options: DockerExecOptions): string[] {
  const args = ["exec"];
  if (options.user) args.push("-u", options.user);
  args.push(options.container, ...options.argv);
  return args;
}

export function buildVolumeArchiveArgv(options: {
  volume: string;
  helperImage: string;
}): string[] {
  return [
    "run",
    "--rm",
    "-v",
    `${options.volume}:/src:ro`,
    options.helperImage,
    "tar",
    "-C",
    "/src",
    "-cf",
    "-",
    ".",
  ];
}

export function buildDockerPutArchiveArgv(options: {
  container: string;
  destinationPath: string;
}): string[] {
  return ["cp", "-", `${options.container}:${options.destinationPath}`];
}

export function buildVolumeRestoreArgv(options: {
  volume: string;
  helperImage: string;
}): string[] {
  return [
    "run",
    "--rm",
    "-i",
    "-v",
    `${options.volume}:/target`,
    options.helperImage,
    "tar",
    "-C",
    "/target",
    "-xf",
    "-",
  ];
}
