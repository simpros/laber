import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ActionFailedError } from "../../errors";
import { filesFromContainerArchive, type BackupFile } from "../archive";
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
      await ctx.docker.stop(container);
      stopped.push(container);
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
      for (const containerPath of config.paths) {
        if (ctx.signal.aborted) throw new Error("Backup aborted");
        ctx.log(
          `Capturing ${containerPath} from ${config.container}...\n`
        );
        let tar: Uint8Array;
        try {
          tar = await ctx.docker.getArchive(
            config.container,
            containerPath
          );
        } catch (error) {
          throw new ActionFailedError(
            `Could not read ${containerPath} from ${config.container}: ${errorMessage(error)}`
          );
        }
        const captured = await filesFromContainerArchive({
          containerPath,
          tarBytes: tar,
          prefix: "files",
        });
        ctx.log(
          `Captured ${captured.length} file(s) from ${containerPath}\n`
        );
        files.push(...captured);
      }
      return { files };
    });
  },
};
