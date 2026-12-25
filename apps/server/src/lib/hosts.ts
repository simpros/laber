import { backupJobs, db, hosts, stacks } from "@laber/db";
import { and, count, eq, ne } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import type { ConfigValue } from "./config";
import type { StackTx } from "./db-tx";
import {
  ActionFailedError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "./errors";
import { listHostContainers } from "./host-containers";
import { testHost } from "./remote-docker";
import { removeRemoteStackSecrets } from "./remote-stack";
import { withRepoLock } from "./repo-lock";
import { loadStackWire } from "./stack-state";
import {
  assertRemoteRoot,
  assertSshHost,
  assertSshPort,
  assertSshUser,
  type HostRow,
} from "./ssh-host";
import { removeStackSecretsDir } from "./stack-secret-files";
import {
  LOCAL_HOST_NAME,
  toWireHost,
  type HostWire,
  type LocalHostWire,
  type StackWire,
} from "./wire";

const logger = getLogger("server", "hosts");

export const LOCAL_HOST_ID = "local";

export type HostInput = {
  name: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshPrivateKey: ConfigValue;
  remoteRoot: string;
};

function assertHostName(value: string): string {
  const name = value.trim();
  if (name === "") throw new ValidationError("Host name is required");
  if (name.toLowerCase() === LOCAL_HOST_NAME.toLowerCase()) {
    throw new ValidationError(
      `Host name "${LOCAL_HOST_NAME}" is reserved for the machine laber runs on`
    );
  }
  return name;
}

function validateHostInput(input: Partial<HostInput>) {
  const { name, sshHost, sshPort, sshUser, sshPrivateKey, remoteRoot } =
    input;
  return {
    ...(name !== undefined && { name: assertHostName(name) }),
    ...(sshHost !== undefined && { sshHost: assertSshHost(sshHost) }),
    ...(sshPort !== undefined && { sshPort: assertSshPort(sshPort) }),
    ...(sshUser !== undefined && { sshUser: assertSshUser(sshUser) }),
    ...(remoteRoot !== undefined && {
      remoteRoot: assertRemoteRoot(remoteRoot),
    }),
    ...(sshPrivateKey !== undefined &&
      sshPrivateKey !== null && {
        sshPrivateKey: sshPrivateKey.trim() === "" ? null : sshPrivateKey,
      }),
  };
}

function assertNameFreeTx(tx: StackTx, name: string, exceptId = ""): void {
  const duplicate = tx
    .select({ id: hosts.id })
    .from(hosts)
    .where(and(eq(hosts.name, name), ne(hosts.id, exceptId)))
    .get();
  if (duplicate) {
    throw new ConflictError("A host with that name already exists");
  }
}

function stackCountTx(tx: StackTx, hostId: string): number {
  return (
    tx
      .select({ count: count() })
      .from(stacks)
      .where(eq(stacks.hostId, hostId))
      .get()?.count ?? 0
  );
}

export async function getHostRow(id: string): Promise<HostRow> {
  const [row] = await db
    .select()
    .from(hosts)
    .where(eq(hosts.id, id))
    .limit(1);
  if (!row) throw new NotFoundError("Host not found");
  return row;
}

// Null covers a local stack and a name without a stack row.
export async function findStackHost(
  stackName: string
): Promise<HostRow | null> {
  const [row] = await db
    .select({ host: hosts })
    .from(stacks)
    .innerJoin(hosts, eq(stacks.hostId, hosts.id))
    .where(eq(stacks.name, stackName))
    .limit(1);
  return row?.host ?? null;
}

export async function listHosts(): Promise<{
  hosts: Array<LocalHostWire | HostWire>;
}> {
  const [rows, counts] = await Promise.all([
    db.select().from(hosts).orderBy(hosts.name),
    db
      .select({ hostId: stacks.hostId, count: count() })
      .from(stacks)
      .groupBy(stacks.hostId),
  ]);
  const countByHost = new Map(counts.map((r) => [r.hostId, r.count]));
  return {
    hosts: [
      { id: LOCAL_HOST_ID, name: LOCAL_HOST_NAME, isLocal: true },
      ...rows.map((row) => toWireHost(row, countByHost.get(row.id) ?? 0)),
    ],
  };
}

export async function createHost(
  input: HostInput
): Promise<{ host: HostWire }> {
  const values = {
    name: assertHostName(input.name),
    sshHost: assertSshHost(input.sshHost),
    sshUser: assertSshUser(input.sshUser),
    ...validateHostInput(input),
  };
  const created = db.transaction((tx) => {
    assertNameFreeTx(tx, values.name);
    return tx.insert(hosts).values(values).returning().get();
  });
  return { host: toWireHost(created, 0) };
}

export async function updateHost(
  id: string,
  input: Partial<HostInput>
): Promise<{ host: HostWire }> {
  await getHostRow(id);
  const values = validateHostInput(input);
  return db.transaction((tx) => {
    if (values.name !== undefined) assertNameFreeTx(tx, values.name, id);
    const updated = tx
      .update(hosts)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(hosts.id, id))
      .returning()
      .get();
    if (!updated) throw new NotFoundError("Host not found");
    return { host: toWireHost(updated, stackCountTx(tx, id)) };
  });
}

export async function deleteHost(id: string): Promise<{ deleted: true }> {
  await getHostRow(id);
  db.transaction((tx) => {
    const assigned = stackCountTx(tx, id);
    if (assigned > 0) {
      throw new ConflictError(
        `Cannot delete host: ${assigned} stack(s) are assigned to it. Move them to another host first.`
      );
    }
    tx.delete(hosts).where(eq(hosts.id, id)).run();
  });
  return { deleted: true };
}

export async function testHostById(id: string): Promise<{
  success: true;
  dockerVersion: string;
  composeVersion: string;
}> {
  return { success: true, ...(await testHost(await getHostRow(id))) };
}

async function getStackWithHost(name: string) {
  const [row] = await db
    .select({ stack: stacks, host: hosts })
    .from(stacks)
    .leftJoin(hosts, eq(stacks.hostId, hosts.id))
    .where(eq(stacks.name, name))
    .limit(1);
  if (!row) throw new NotFoundError("Stack not found");
  return row;
}

async function assertNoContainers(
  stackName: string,
  host: HostRow | null
): Promise<void> {
  let existing: number;
  try {
    existing = (await listHostContainers(host, stackName)).length;
  } catch (e) {
    throw new ActionFailedError(
      `Cannot change host: cannot verify containers for stack ${stackName} (${errorMessage(e)})`
    );
  }
  if (existing > 0) {
    throw new ConflictError(
      `Cannot change host: stack ${stackName} still has containers on ${host?.name ?? LOCAL_HOST_NAME}. Stop it first.`
    );
  }
}

export async function setStackHost(
  name: string,
  requested: string | null
): Promise<StackWire> {
  const hostId = requested === LOCAL_HOST_ID ? null : requested;
  const { stack: pre } = await getStackWithHost(name);
  return withRepoLock(pre.repositoryId, async () => {
    const { stack, host: current } = await getStackWithHost(name);
    if (hostId === stack.hostId) return loadStackWire(stack, current);
    if (hostId !== null) await getHostRow(hostId);
    await assertNoContainers(name, current);

    const { updated, next } = db.transaction((tx) => {
      const next =
        hostId === null
          ? null
          : tx.select().from(hosts).where(eq(hosts.id, hostId)).get();
      if (next === undefined) throw new NotFoundError("Host not found");
      if (next) {
        // Backup recipes only reach the local Docker daemon.
        const job = tx
          .select({ name: backupJobs.name })
          .from(backupJobs)
          .where(eq(backupJobs.stackId, stack.id))
          .get();
        if (job) {
          throw new ConflictError(
            `Cannot change host: backup job "${job.name}" uses stack ${name}, and backups only support stacks on the local host. Delete or unlink it first.`
          );
        }
      }
      const updated = tx
        .update(stacks)
        .set({ hostId, updatedAt: new Date() })
        .where(eq(stacks.id, stack.id))
        .returning()
        .get();
      return { updated, next };
    });

    try {
      if (current) await removeRemoteStackSecrets(current, stack.id);
      else removeStackSecretsDir(stack.id);
    } catch (e) {
      logger.warn(
        "Managed secrets of stack {stack} were left on {host}: {error}",
        {
          stack: name,
          host: current?.name ?? LOCAL_HOST_NAME,
          error: errorMessage(e),
        }
      );
    }
    return loadStackWire(updated, next);
  });
}
