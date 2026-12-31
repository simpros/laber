import { rmSync } from "fs";
import { basename, join } from "path";
import { errorMessage } from "@laber/logging";
import { t } from "elysia";
import { boundOutputText } from "../../../libs/bounded-output";
import { ActionFailedError, InputError } from "../../../libs/errors";
import {
  assertContainerPath,
  assertSafeRelativePath,
  containerArchiveEntryName,
  inspectTarFile,
  rewriteTarRootName,
  type BackupFile,
} from "../archive";
import type { BackupRecipe } from "../types";
import {
  argvList,
  containerName,
  containerPathList,
  optionalContainerPathList,
  parseRecipeConfig,
  userName,
} from "./schema";

const restoreConfigSchema = t.Object({
  argv: argvList(),
  user: t.Optional(userName()),
  paths: containerPathList("Restore path"),
});

const configSchema = t.Object({
  container: containerName("Container"),
  user: t.Optional(userName()),
  argv: argvList(),
  outputPaths: containerPathList("Output path"),
  requirePaths: optionalContainerPathList("Required path"),
  createOutputPaths: t.Optional(t.Boolean({ default: true })),
  restore: t.Optional(restoreConfigSchema),
});

type RestoreConfig = {
  argv: string[];
  user?: string;
  paths: string[];
};

type ExecExportConfig = {
  container: string;
  user?: string;
  argv: string[];
  outputPaths: string[];
  requirePaths: string[];
  createOutputPaths: boolean;
  restore?: RestoreConfig;
};

function missingRestoreConfig(): InputError {
  return new InputError(
    "exec-export restore is not configured: add config.restore.argv, config.restore.paths (and optionally config.restore.user) to the backup job before restoring."
  );
}

export const execExportRecipe: BackupRecipe = {
  kind: "exec-export",
  label: "Exec export",
  description:
    "Runs an exporter inside a container, verifies required output paths, captures the produced paths, then removes them in a finally step.",
  fields: [
    {
      name: "container",
      label: "Container",
      kind: "text",
      required: true,
      placeholder: "paperless-webserver-1",
    },
    {
      name: "user",
      label: "User (optional)",
      kind: "text",
      required: false,
      placeholder: "paperless",
      help: "Optional user or user:group passed to docker exec.",
    },
    {
      name: "argv",
      label: "Command",
      kind: "string-list",
      required: true,
      placeholder:
        "/usr/src/paperless/src/manage.py\ndocument_exporter\n/tmp/export",
      help: "Executable and arguments, one per line. Passed to docker exec without a shell.",
    },
    {
      name: "outputPaths",
      label: "Output paths",
      kind: "string-list",
      required: true,
      placeholder: "/tmp/export",
      help: "Absolute container paths captured after the command and removed from the container afterwards.",
    },
    {
      name: "requirePaths",
      label: "Required paths (optional)",
      kind: "string-list",
      required: false,
      placeholder: "/tmp/export/manifest.json",
      help: "Absolute paths that must exist before output is captured.",
    },
    {
      name: "createOutputPaths",
      label: "Create output directories before export",
      kind: "boolean",
      required: false,
      defaultValue: true,
      help: "Creates each output path as a directory before running the command. Turn off when an output path is a file or must be absent (for example pg_dump -f /tmp/dump.sql).",
    },
    {
      name: "restore.argv",
      label: "Restore command (optional)",
      kind: "string-list",
      required: false,
      placeholder:
        "/usr/src/paperless/src/manage.py\ndocument_importer\n/tmp/import",
      help: "Executable and arguments run after files are placed during restore. Passed to docker exec without a shell. Required to enable restore for this recipe.",
    },
    {
      name: "restore.paths",
      label: "Restore paths (optional)",
      kind: "string-list",
      required: false,
      placeholder: "/tmp/import",
      help: "Absolute container paths where captured files are placed before running the restore command, one per captured output path in order.",
    },
    {
      name: "restore.user",
      label: "Restore user (optional)",
      kind: "text",
      required: false,
      placeholder: "paperless",
      help: "Optional user or user:group for the restore command. Defaults to the recipe user.",
    },
  ],
  parseConfig: (input) =>
    parseRecipeConfig(configSchema, input, "exec-export"),
  targetContainer: (config) => (config as ExecExportConfig).container,
  redactConfig: (input) => {
    const config = input as ExecExportConfig;
    return {
      ...config,
      argv: config.argv.map((argument, index) =>
        index === 0 ? argument : "<redacted>"
      ),
    };
  },
  async backup(ctx) {
    const config = ctx.config as ExecExportConfig;
    ctx.log(`Running in ${config.container}: ${config.argv[0]}\n`);

    const files: BackupFile[] = [];
    let failure: unknown;
    try {
      if (ctx.signal.aborted) throw new Error("Backup aborted");
      if (config.createOutputPaths !== false) {
        ctx.log(
          `Preparing output directories ${config.outputPaths.join(", ")} in ${config.container}...\n`
        );
        const prepared = await ctx.docker.exec(
          config.container,
          ["mkdir", "-p", "--", ...config.outputPaths],
          config.user
        );
        if (prepared.exitCode !== 0) {
          throw new ActionFailedError(
            `Could not create output path in ${config.container} (exit code ${prepared.exitCode})${prepared.output ? `: ${prepared.output.trim()}` : ""}`
          );
        }
      }
      const result = await ctx.docker.exec(
        config.container,
        config.argv,
        config.user
      );
      if (result.output) ctx.log(boundOutputText(result.output));
      if (result.exitCode !== 0) {
        throw new ActionFailedError(
          `Command in ${config.container} exited with code ${result.exitCode}`
        );
      }

      for (const [index, requiredPath] of config.requirePaths.entries()) {
        ctx.log(`Verifying required path ${requiredPath}...\n`);
        const destPath = join(ctx.workDir, `verify-${index}.tar`);
        try {
          await ctx.docker.getArchive(
            config.container,
            requiredPath,
            destPath
          );
          const verified = await inspectTarFile(destPath);
          if (verified.entries === 0) {
            throw new Error("archive is empty");
          }
        } catch (error) {
          throw new ActionFailedError(
            `Required path ${requiredPath} is missing in ${config.container}: ${errorMessage(error)}`
          );
        } finally {
          rmSync(destPath, { force: true });
        }
      }

      for (const [index, outputPath] of config.outputPaths.entries()) {
        if (ctx.signal.aborted) throw new Error("Backup aborted");
        ctx.log(`Capturing output ${outputPath}...\n`);
        const destPath = join(ctx.workDir, `output-${index}.tar`);
        try {
          await ctx.docker.getArchive(
            config.container,
            outputPath,
            destPath
          );
        } catch (error) {
          throw new ActionFailedError(
            `Could not read output ${outputPath} from ${config.container}: ${errorMessage(error)}`
          );
        }
        const captured = await inspectTarFile(destPath);
        if (captured.entries === 0) {
          throw new ActionFailedError(
            `Output path ${outputPath} produced no files in ${config.container}`
          );
        }
        ctx.log(
          `Captured ${captured.entries} entry(ies) from ${outputPath}\n`
        );
        files.push({
          name: containerArchiveEntryName(outputPath),
          path: destPath,
        });
      }
    } catch (error) {
      failure = error;
    } finally {
      const cleanup = ["rm", "-rf", "--", ...config.outputPaths];
      ctx.log(
        `Cleaning up ${config.outputPaths.join(", ")} in ${config.container}...\n`
      );
      try {
        const result = await ctx.docker.exec(
          config.container,
          cleanup,
          config.user
        );
        if (result.exitCode !== 0) {
          const message = `Cleanup in ${config.container} exited with code ${result.exitCode}${result.output ? `: ${result.output.trim()}` : ""}`;
          if (failure === undefined && files.length === 0) {
            failure = new ActionFailedError(message);
          } else {
            ctx.log(`Warning: ${message}\n`);
          }
        }
      } catch (error) {
        if (failure === undefined && files.length === 0) {
          failure = error;
        } else {
          ctx.log(
            `Warning: cleanup failed in ${config.container}: ${errorMessage(error)}\n`
          );
        }
      }
    }
    if (failure !== undefined) throw failure;
    return { files };
  },
  validateRestore(input) {
    const config = input as ExecExportConfig;
    if (!config.restore) throw missingRestoreConfig();
    if (config.restore.paths.length !== config.outputPaths.length) {
      throw new InputError(
        `exec-export restore.paths must list one path per output path (${config.outputPaths.length} expected, got ${config.restore.paths.length})`
      );
    }
  },
  async restore(ctx) {
    const config = ctx.config as ExecExportConfig;
    if (!config.restore) throw missingRestoreConfig();
    const restore = config.restore;
    if (restore.paths.length !== config.outputPaths.length) {
      throw new ActionFailedError(
        `exec-export restore.paths must list one path per output path (${config.outputPaths.length} expected, got ${restore.paths.length})`
      );
    }
    const captured = ctx.manifest.files.filter(
      (file) =>
        file.path.startsWith("files/") && file.path.endsWith(".tar")
    );
    if (captured.length === 0) {
      throw new ActionFailedError(
        "Backup archive contains no captured exec-export files to restore"
      );
    }
    if (captured.length !== restore.paths.length) {
      throw new ActionFailedError(
        `Backup archive contains ${captured.length} captured path(s) but restore.paths lists ${restore.paths.length}`
      );
    }
    for (const [index, file] of captured.entries()) {
      if (ctx.signal.aborted) throw new Error("Restore aborted");
      const safeFile = assertSafeRelativePath(
        file.path,
        "Captured file path"
      );
      const tarPath = join(ctx.workDir, safeFile);
      const originalPath = assertContainerPath(
        `/${safeFile.slice("files/".length, -".tar".length)}`,
        "Captured container path"
      );
      const targetPath = restore.paths[index]!;
      const fromRoot = basename(originalPath);
      const toRoot = basename(targetPath);
      let uploadPath = tarPath;
      if (fromRoot !== toRoot) {
        uploadPath = join(ctx.workDir, `restore-${index}.tar`);
        await rewriteTarRootName({
          sourcePath: tarPath,
          destPath: uploadPath,
          fromRoot,
          toRoot,
        });
      }
      ctx.log(
        `Placing ${originalPath} at ${targetPath} in ${config.container}...\n`
      );
      await ctx.docker.putArchive(
        config.container,
        targetPath,
        uploadPath
      );
    }
    const user = restore.user ?? config.user;
    ctx.log(
      `Running restore command in ${config.container}: ${restore.argv[0]}\n`
    );
    const result = await ctx.docker.exec(
      config.container,
      restore.argv,
      user
    );
    if (result.output) ctx.log(boundOutputText(result.output));
    if (result.exitCode !== 0) {
      throw new ActionFailedError(
        `Restore command in ${config.container} exited with code ${result.exitCode}`
      );
    }
  },
};
