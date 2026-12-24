import { existsSync } from "fs";
import { join } from "path";
import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ActionFailedError } from "../../errors";
import {
  inspectTarFile,
  volumeArchiveEntryName,
  type BackupFile,
} from "../archive";
import type { BackupRecipe } from "../types";
import {
  containerNameList,
  helperImage,
  parseRecipeConfig,
  volumeName,
} from "./schema";

const configSchema = v.object({
  volume: volumeName(),
  helperImage: v.optional(helperImage(), "alpine:3"),
  stop: containerNameList("Stop container"),
});

export const volumeArchiveRecipe: BackupRecipe = {
  kind: "volume-archive",
  label: "Docker volume",
  description:
    "Streams a Docker volume through a read-only helper container and captures its contents.",
  fields: [
    {
      name: "volume",
      label: "Volume",
      kind: "text",
      required: true,
      placeholder: "paperless_media",
      help: "Docker volume name.",
    },
    {
      name: "helperImage",
      label: "Helper image",
      kind: "text",
      required: false,
      defaultValue: "alpine:3",
      placeholder: "alpine:3",
      help: "Pinned image used to tar the volume read-only.",
    },
    {
      name: "stop",
      label: "Stop containers while archiving",
      kind: "string-list",
      required: false,
      placeholder: "paperless-webserver-1",
      help: "Optional containers stopped before capture and restarted in a finally step.",
    },
  ],
  parseConfig: (input) =>
    parseRecipeConfig(configSchema, input, "volume-archive"),
  async backup(ctx) {
    const config = ctx.config as v.InferOutput<typeof configSchema>;
    const stopped: string[] = [];
    let files: BackupFile[] = [];
    let failure: unknown;
    try {
      if (ctx.signal.aborted) throw new Error("Backup aborted");
      if (!(await ctx.docker.volumeExists(config.volume))) {
        throw new ActionFailedError(
          `Docker volume ${config.volume} does not exist`
        );
      }
      for (const container of config.stop) {
        ctx.log(`Stopping container ${container}...\n`);
        const wasStopped = await ctx.docker.stop(container);
        if (wasStopped !== false) stopped.push(container);
      }
      if (ctx.signal.aborted) throw new Error("Backup aborted");
      ctx.log(
        `Streaming volume ${config.volume} using ${config.helperImage}...\n`
      );
      const destPath = join(ctx.workDir, "volume.tar");
      try {
        await ctx.docker.captureVolume(
          config.volume,
          config.helperImage,
          destPath
        );
      } catch (error) {
        throw new ActionFailedError(
          `Could not archive volume ${config.volume}: ${errorMessage(error)}`
        );
      }
      const inspected = await inspectTarFile(destPath);
      if (inspected.entries === 0) {
        throw new ActionFailedError(
          `Volume ${config.volume} produced no files`
        );
      }
      ctx.log(
        `Captured ${inspected.entries} entry(ies) from ${config.volume}\n`
      );
      files = [
        {
          name: volumeArchiveEntryName(config.volume),
          path: destPath,
        },
      ];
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
    return { files };
  },
  async restore(ctx) {
    const config = ctx.config as v.InferOutput<typeof configSchema>;
    if (!(await ctx.docker.volumeExists(config.volume))) {
      throw new ActionFailedError(
        `Docker volume ${config.volume} does not exist`
      );
    }
    const entry = volumeArchiveEntryName(config.volume);
    const tarPath = join(ctx.workDir, entry);
    if (!existsSync(tarPath)) {
      throw new ActionFailedError(
        `Backup archive is missing ${entry} for volume ${config.volume}`
      );
    }
    const stopped: string[] = [];
    let failure: unknown;
    try {
      for (const container of config.stop) {
        ctx.log(`Stopping container ${container}...\n`);
        const wasStopped = await ctx.docker.stop(container);
        if (wasStopped !== false) stopped.push(container);
      }
      ctx.log(
        `Restoring volume ${config.volume} using ${config.helperImage}...\n`
      );
      try {
        await ctx.docker.restoreVolume(
          config.volume,
          config.helperImage,
          tarPath
        );
      } catch (error) {
        throw new ActionFailedError(
          `Could not restore volume ${config.volume}: ${errorMessage(error)}`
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
