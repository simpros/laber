import { dirname } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { db, stackEnvVars, stackSecrets } from "@laber/db";
import { eq } from "drizzle-orm";
import { parseComposeDocument } from "../../libs/compose-parse";
import { assertValidEnvKey } from "../../libs/deploy";
import {
  getStackAndRepo,
  assertStackName,
  withLockedStack,
} from "../../libs/stack-context";
import type { ConfigValue } from "../../libs/config";
import { ConflictError, InputError } from "../../libs/errors";
import type { StackTx } from "../../libs/db-tx";

export async function saveComposeContent(name: string, content: string) {
  if (!content) {
    throw new InputError("Compose content must not be empty");
  }
  return withLockedStack(name, async ({ stack, composePath }) => {
    if (stack.pinnedCommit) {
      throw new ConflictError(
        `Cannot edit compose file: stack ${name} is pinned to commit ${stack.pinnedCommit}`
      );
    }
    parseComposeDocument(content, composePath);

    mkdirSync(dirname(composePath), { recursive: true });
    writeFileSync(composePath, content, "utf-8");

    return { success: true };
  });
}

type StoredValue = { value: string; createdAt: Date; updatedAt: Date };
type KeyedRow = StoredValue & { key: string };

// Saving replaces the whole bag; an unchanged value keeps its updatedAt, which
// is what marks a key as changed since the last deploy.
function replaceNullableKeyedRows(
  existingByKey: Map<string, StoredValue>,
  entries: Array<{ key: string; value: ConfigValue }>
): KeyedRow[] {
  const now = new Date();
  return entries.map((e) => {
    const existing = existingByKey.get(e.key);
    const value = e.value ?? existing?.value ?? "";
    return {
      key: e.key,
      value,
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing?.value === value ? existing.updatedAt : now,
    };
  });
}

import type * as StacksModel from "./model";

type EnvEntry = StacksModel.ByNameEnvPut["Body"]["entries"][number];

type SecretEntry = StacksModel.ByNameSecretsPut["Body"]["entries"][number];

async function replaceStackKeyedBag(options: {
  name: string;
  entries: Array<{ key: string; value: ConfigValue }>;
  loadExisting: (tx: StackTx, stackId: string) => Map<string, StoredValue>;
  writeAll: (tx: StackTx, stackId: string, merged: KeyedRow[]) => void;
}): Promise<{ success: true }> {
  assertStackName(options.name);
  const { stack } = await getStackAndRepo(options.name);

  db.transaction((tx) => {
    const existingByKey = options.loadExisting(tx, stack.id);
    const merged = replaceNullableKeyedRows(
      existingByKey,
      options.entries
    );
    options.writeAll(tx, stack.id, merged);
  });

  return { success: true };
}

export async function replaceStackEnv(name: string, entries: EnvEntry[]) {
  for (const entry of entries) assertValidEnvKey(entry.key);
  const isSecretByKey = new Map(entries.map((e) => [e.key, e.isSecret]));
  return replaceStackKeyedBag({
    name,
    entries,
    loadExisting: (tx, stackId) => {
      const existing = tx
        .select()
        .from(stackEnvVars)
        .where(eq(stackEnvVars.stackId, stackId))
        .all();
      return new Map(existing.map((e) => [e.key, e]));
    },
    writeAll: (tx, stackId, merged) => {
      tx.delete(stackEnvVars)
        .where(eq(stackEnvVars.stackId, stackId))
        .run();
      if (merged.length > 0) {
        tx.insert(stackEnvVars)
          .values(
            merged.map((e) => ({
              stackId,
              key: e.key,
              value: e.value,
              isSecret: isSecretByKey.get(e.key) ?? false,
              createdAt: e.createdAt,
              updatedAt: e.updatedAt,
            }))
          )
          .run();
      }
    },
  });
}

export async function replaceStackSecrets(
  name: string,
  entries: SecretEntry[]
) {
  return replaceStackKeyedBag({
    name,
    entries: entries.map((e) => ({ key: e.name, value: e.value })),
    loadExisting: (tx, stackId) => {
      const existing = tx
        .select()
        .from(stackSecrets)
        .where(eq(stackSecrets.stackId, stackId))
        .all();
      return new Map(existing.map((s) => [s.name, s]));
    },
    writeAll: (tx, stackId, merged) => {
      tx.delete(stackSecrets)
        .where(eq(stackSecrets.stackId, stackId))
        .run();
      if (merged.length > 0) {
        tx.insert(stackSecrets)
          .values(
            merged.map((e) => ({
              stackId,
              name: e.key,
              value: e.value,
              createdAt: e.createdAt,
              updatedAt: e.updatedAt,
            }))
          )
          .run();
      }
    },
  });
}
