import { existsSync } from "fs";
import { join } from "path";
import { errorMessage } from "@laber/logging";
import { t } from "elysia";
import { ActionFailedError } from "../../../libs/errors";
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
import { withStoppedContainers } from "./with-stopped-containers";

const configSchema = t.Object({
  volume: volumeName(),
  helperImage: t.Optional(helperImage({ default: "alpine:3" })),
  stop: containerNameList("Stop container"),
});

type VolumeArchiveConfig = {
  volume: string;
  helperImage: string;
  stop: string[];
};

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
    const config = ctx.config as VolumeArchiveConfig;
    if (ctx.signal.aborted) throw new Error("Backup aborted");
    if (!(await ctx.docker.volumeExists(config.volume))) {
      throw new ActionFailedError(
        `Docker volume ${config.volume} does not exist`
      );
    }
    const destPath = join(ctx.workDir, "volume.tar");
    await withStoppedContainers(ctx, config.stop, async () => {
      if (ctx.signal.aborted) throw new Error("Backup aborted");
      ctx.log(
        `Streaming volume ${config.volume} using ${config.helperImage}...\n`
      );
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
    });
    const inspected = await inspectTarFile(destPath);
    if (inspected.entries === 0) {
      throw new ActionFailedError(
        `Volume ${config.volume} produced no files`
      );
    }
    ctx.log(
      `Captured ${inspected.entries} entry(ies) from ${config.volume}\n`
    );
    const files: BackupFile[] = [
      {
        name: volumeArchiveEntryName(config.volume),
        path: destPath,
      },
    ];
    return { files };
  },
  async restore(ctx) {
    const config = ctx.config as VolumeArchiveConfig;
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
    await withStoppedContainers(ctx, config.stop, async () => {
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
    });
  },
};
