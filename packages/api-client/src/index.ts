import { treaty, type Treaty } from "@elysia/eden";
import type { App } from "@laber/server/api-type";

export type ApiClient = Treaty.Instance<App>;

export type {
  Activity,
  ActivityEvent,
  ActivityStatus,
  BackupArtifactWire,
  BackupDestinationWire,
  BackupJobLastRunWire,
  BackupJobWire,
  BackupJobDestinationWire,
  BackupRestoreWire,
  BackupRecipeWire,
  BackupRunWire,
  ContainerInfo,
  CoreConfigEntry,
  CoreDynamicFile,
  CoreKey,
  HostWire,
  LocalHostWire,
  PinMode,
  RecipeFieldKind,
  RecipeFieldMeta,
  RecipeMeta,
  RepositoryRemoteWire,
  RepositoryWire,
  StackEnvVarWire,
  StackStatus,
  StackCommitWire,
  StackStateWire,
  StackWire,
  UpdateState,
  VersionStatus,
} from "@laber/server/api-type";

export type ApiClientOptions = {
  headers?: Treaty.Config["headers"];
  fetcher?: Treaty.Config["fetcher"];
  onRequest?: Treaty.Config["onRequest"];
  onResponse?: Treaty.Config["onResponse"];
};

export function createApiClient(
  baseUrl: string,
  options: ApiClientOptions = {}
): ApiClient {
  return treaty<App>(baseUrl, {
    headers: options.headers,
    fetcher: options.fetcher,
    onRequest: options.onRequest,
    onResponse: options.onResponse,
  });
}
