import { existsSync } from "fs";
import { join } from "path";
import { errorMessage } from "@laber/logging";
import { t } from "elysia";
import { ActionFailedError } from "../../../libs/errors";
import {
  containerArchiveEntryName,
  inspectTarFile,
  type BackupFile,
} from "../archive";
import type { BackupRecipe } from "../types";
import {
  containerName,
  containerNameList,
  containerPathList,
  parseRecipeConfig,
} from "./schema";
import { withStoppedContainers } from "./with-stopped-containers";

const configSchema = t.Object({
  container: containerName("Container"),
  paths: containerPathList("Path"),
  stop: containerNameList("Stop container"),
});

type ContainerFilesConfig = {
  container: string;
  paths: string[];
  stop: string[];
};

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
  targetContainer: (config) => (config as ContainerFilesConfig).container,
  async backup(ctx) {
    const config = ctx.config as ContainerFilesConfig;
    const captured = await withStoppedContainers(
      ctx,
      config.stop,
      async () => {
        const items: Array<{ containerPath: string; destPath: string }> =
          [];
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
          items.push({ containerPath, destPath });
        }
        return items;
      }
    );
    const files: BackupFile[] = [];
    for (const { containerPath, destPath } of captured) {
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
  },
  async restore(ctx) {
    const config = ctx.config as ContainerFilesConfig;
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
    await withStoppedContainers(ctx, stopList, async () => {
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
    });
  },
};
