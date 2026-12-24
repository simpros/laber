import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ActionFailedError } from "../../errors";
import { filesFromContainerArchive, type BackupFile } from "../archive";
import type { BackupRecipe } from "../types";
import {
  argvList,
  containerName,
  containerPathList,
  parseRecipeConfig,
  userName,
} from "./schema";

const configSchema = v.object({
  container: containerName("Container"),
  user: v.optional(userName()),
  argv: argvList(),
  outputPaths: containerPathList("Output path"),
  requirePaths: containerPathList("Required path", { optional: true }),
});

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
  ],
  parseConfig: (input) =>
    parseRecipeConfig(configSchema, input, "exec-export"),
  async backup(ctx) {
    const config = ctx.config as v.InferOutput<typeof configSchema>;
    const command = config.argv.join(" ");
    ctx.log(`Running in ${config.container}: ${command}\n`);

    const files: BackupFile[] = [];
    let failure: unknown;
    try {
      if (ctx.signal.aborted) throw new Error("Backup aborted");
      const result = await ctx.docker.exec(
        config.container,
        config.argv,
        config.user
      );
      if (result.output) ctx.log(result.output);
      if (result.exitCode !== 0) {
        throw new ActionFailedError(
          `Command in ${config.container} exited with code ${result.exitCode}`
        );
      }

      for (const requiredPath of config.requirePaths) {
        ctx.log(`Verifying required path ${requiredPath}...\n`);
        try {
          const tar = await ctx.docker.getArchive(
            config.container,
            requiredPath
          );
          const verified = await filesFromContainerArchive({
            containerPath: requiredPath,
            tarBytes: tar,
            prefix: "verify",
          });
          if (verified.length === 0) {
            throw new Error("archive is empty");
          }
        } catch (error) {
          throw new ActionFailedError(
            `Required path ${requiredPath} is missing in ${config.container}: ${errorMessage(error)}`
          );
        }
      }

      for (const outputPath of config.outputPaths) {
        if (ctx.signal.aborted) throw new Error("Backup aborted");
        ctx.log(`Capturing output ${outputPath}...\n`);
        let tar: Uint8Array;
        try {
          tar = await ctx.docker.getArchive(config.container, outputPath);
        } catch (error) {
          throw new ActionFailedError(
            `Could not read output ${outputPath} from ${config.container}: ${errorMessage(error)}`
          );
        }
        const captured = await filesFromContainerArchive({
          containerPath: outputPath,
          tarBytes: tar,
          prefix: "files",
        });
        if (captured.length === 0) {
          throw new ActionFailedError(
            `Output path ${outputPath} produced no files in ${config.container}`
          );
        }
        ctx.log(
          `Captured ${captured.length} file(s) from ${outputPath}\n`
        );
        files.push(...captured);
      }
    } catch (error) {
      failure = error;
    } finally {
      const cleanup = ["rm", "-rf", "--", ...config.outputPaths];
      ctx.log(
        `Cleaning up ${config.outputPaths.join(", ")} in ${config.container}...\n`
      );
      try {
        const result = await ctx.docker.exec(config.container, cleanup);
        if (result.exitCode !== 0) {
          const message = `Cleanup in ${config.container} exited with code ${result.exitCode}${result.output ? `: ${result.output.trim()}` : ""}`;
          if (failure === undefined) {
            failure = new ActionFailedError(message);
          } else {
            ctx.log(`Warning: ${message}\n`);
          }
        }
      } catch (error) {
        if (failure === undefined) {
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
};
