import { getProcessEnv } from "../env";

// Docker CLI/config vars stay available so remote daemons and credential helpers still work; server secrets never reach compose interpolation.
export const COMPOSE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LANGUAGE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const;

// Git/ssh needs the agent socket and user config locations, never the server's secrets.
export const GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LANGUAGE",
  "XDG_CONFIG_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "USER",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
] as const;

export const SSH_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SSH_AUTH_SOCK",
] as const;

export function buildChildEnv(
  source: Readonly<Record<string, string | undefined>>,
  allowlist: readonly string[]
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function buildComposeEnv(
  source: Readonly<Record<string, string | undefined>> = getProcessEnv()
): Record<string, string> {
  return buildChildEnv(source, COMPOSE_ENV_ALLOWLIST);
}

export function buildGitEnv(
  source: Readonly<Record<string, string | undefined>> = getProcessEnv()
): Record<string, string> {
  return buildChildEnv(source, GIT_ENV_ALLOWLIST);
}

export function buildSshEnv(
  source: Readonly<Record<string, string | undefined>> = getProcessEnv()
): Record<string, string> {
  return buildChildEnv(source, SSH_ENV_ALLOWLIST);
}
