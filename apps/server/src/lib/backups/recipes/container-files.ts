import { existsSync } from "fs";
import { join } from "path";
import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ActionFailedError } from "../../errors";
import {
  containerArchiveEntryName,
  inspectTarFile,
  type BackupFile,
} from "../archive";
import type { BackupRecipe, BackupRecipeContext } from "../types";
import {
  containerName,
  containerNameList,
  containerPathList,
  parseRecipeConfig,
} from "./schema";

const configSchema = v.object({
  container: containerName("Container"),
  paths: containerPathList("Path"),
  stop: containerNameList("Stop container"),
});

async function stopContainers<T>(
  ctx: BackupRecipeContext,
  containers: string[],
  fn: () => Promise<T>
): Promise<T> {
  const stopped: string[] = [];
  let result: T | undefined;
  let failure: unknown;
  try {
    for (const container of containers) {
      ctx.log(`Stopping container ${container}...\n`);
      const wasStopped = await ctx.docker.stop(container);
      if (wasStopped !== false) stopped.push(container);
    }
    result = await fn();
  } catch (error) {
    failure = error;
  } finally {
    for (const container of stopped.reverse()) {
      ctx.log(`Starting container ${container}...\n`);
      try {
        await ctx.docker.start(container);
      } catch (error) {
        if (failure === undefined) {
          failure = new ActionFailedError(
            `Failed to restart container ${container}: ${errorMessage(error)}`
          );
        } else {
          ctx.log(
            `Warning: failed to restart ${container}: ${errorMessage(error)}\n`
          );
        }
      }
    }
  }
  if (failure !== undefined) throw failure;
  return result as T;
}

export const containerFilesRecipe: BackupRecipe = {
  kind: "container-files",
  label: "Container files",
  description:
    "Captures one or more paths from a container filesystem, optionally stopping containers while files are copied.",
  fields: [
    {
      name: "container",
      label: "Container",
      kind: "text",
      required: true,
      placeholder: "grafana-1",
    },
    {
      name: "paths",
      label: "Paths",
      kind: "string-list",
      required: true,
      placeholder: "/etc/grafana",
      help: "Absolute container paths, one per line.",
    },
    {
      name: "stop",
      label: "Stop containers while copying",
      kind: "string-list",
      required: false,
      placeholder: "grafana-1",
      help: "Optional containers stopped before capture and restarted in a finally step.",
    },
  ],
  parseConfig: (input) =>
    parseRecipeConfig(configSchema, input, "container-files"),
  async backup(ctx) {
    const config = ctx.config as v.InferOutput<typeof configSchema>;
    return stopContainers(ctx, config.stop, async () => {
      const files: BackupFile[] = [];
      for (const [index, containerPath] of config.paths.entries()) {
        if (ctx.signal.aborted) throw new Error("Backup aborted");
        ctx.log(
          `Capturing ${containerPath} from ${config.container}...\n`
        );
        const destPath = join(ctx.workDir, `path-${index}.tar`);
        try {
          await ctx.docker.getArchive(
            config.container,
            containerPath,
            destPath
          );
        } catch (error) {
          throw new ActionFailedError(
            `Could not read ${containerPath} from ${config.container}: ${errorMessage(error)}`
          );
        }
        const inspected = await inspectTarFile(destPath);
        if (inspected.entries === 0) {
          throw new ActionFailedError(
            `Path ${containerPath} produced no files in ${config.container}`
          );
        }
        ctx.log(
          `Captured ${inspected.entries} entry(ies) from ${containerPath}\n`
        );
        files.push({
          name: containerArchiveEntryName(containerPath),
          path: destPath,
        });
      }
      return { files };
    });
  },
  async restore(ctx) {
    const config = ctx.config as v.InferOutput<typeof configSchema>;
    const stopList =
      config.stop.length > 0 ? config.stop : [config.container];
    if (config.stop.length > 0) {
      ctx.log(
        `Stopping configured containers while restoring: ${stopList.join(", ")}\n`
      );
    } else {
      ctx.log(
        `No stop containers configured; stopping target container ${config.container} while restoring.\n`
      );
    }
    const stopped: string[] = [];
    let failure: unknown;
    try {
      for (const container of stopList) {
        ctx.log(`Stopping container ${container}...\n`);
        const wasStopped = await ctx.docker.stop(container);
        if (wasStopped !== false) stopped.push(container);
      }
      for (const containerPath of config.paths) {
        if (ctx.signal.aborted) throw new Error("Restore aborted");
        const entry = containerArchiveEntryName(containerPath);
        const tarPath = join(ctx.workDir, entry);
        if (!existsSync(tarPath)) {
          throw new ActionFailedError(
            `Backup archive is missing ${entry} for ${containerPath}`
          );
        }
        ctx.log(
          `Restoring ${containerPath} into ${config.container}...\n`
        );
        await ctx.docker.putArchive(
          config.container,
          containerPath,
          tarPath
        );
      }
    } catch (error) {
      failure = error;
    } finally {
      for (const container of stopped.reverse()) {
        ctx.log(`Starting container ${container}...\n`);
        try {
          await ctx.docker.start(container);
        } catch (error) {
          if (failure === undefined) {
            failure = new ActionFailedError(
              `Failed to restart container ${container}: ${errorMessage(error)}`
            );
          } else {
            ctx.log(
              `Warning: failed to restart ${container}: ${errorMessage(error)}\n`
            );
          }
        }
      }
    }
    if (failure !== undefined) throw failure;
  },
};
