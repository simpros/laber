import "./setup";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { hostname } from "os";
import { join } from "path";
import type { ContainerInspectInfo } from "dockerode";
import { app } from "../src/app";
import { DATA_DIR } from "../src/libs/config";
import {
  analyzeCompose,
  collectInterpolationKeys,
  deriveInterpolationEnv,
} from "../src/routes/system/service";
import {
  applyUpdate,
  rewriteEnvPin,
  rewriteImagePin,
  writeUpdateState,
  type UpdatePlan,
  type UpdateState,
} from "../src/scripts/update-helper";
import { dockerStub, resetDockerStub } from "./docker-stub";
import { jsonReq, ownerSession, req } from "./helpers";

const SYSTEM_DIR = join(DATA_DIR, "system");
const STATE_PATH = join(SYSTEM_DIR, "update-state.json");
const COMPOSE_PATH = "/srv/homelab/laber/docker-compose.yaml";

const COMPOSE = `# image: ghcr.io/simpros/laber:0.0.1
services:
  proxy:
    image: ghcr.io/simpros/laber:0.9.0
  laber:
    # pinned by Renovate
    image: "ghcr.io/simpros/laber:0.9.0" # keep in sync
    command: |
      image: ghcr.io/simpros/laber:0.9.0
    environment:
      DATA_DIR: \${LABER_DATA_DIR:-/opt/laber/data}
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:?required}
      BETTER_AUTH_BASE_URL: https://laber.\${ROOT_DOMAIN:?required}
      PRICE: $$NOT_A_VARIABLE
networks:
  main:
    external: true
`;
const UPDATED = COMPOSE.replace(
  '"ghcr.io/simpros/laber:0.9.0" #',
  '"ghcr.io/simpros/laber:0.10.0" #'
);

const ENV_PATH = "/srv/homelab/laber/environment.env";
const ENV_LABEL = "com.docker.compose.project.environment_file";
const ENV_PINNED_COMPOSE = COMPOSE.replace(
  '"ghcr.io/simpros/laber:0.9.0" #',
  '"ghcr.io/simpros/laber:${LABER_VERSION:?LABER_VERSION is required}" #'
);
const PINNED_ENV = `# LABER_VERSION=0.0.1
ROOT_DOMAIN=example.com
LABER_VERSION="0.9.0" # written by laber
OTHER_LABER_VERSION=0.9.0
BETTER_AUTH_SECRET='s3cret=$x'
`;
const UPDATED_ENV = PINNED_ENV.replace('"0.9.0"', '"0.10.0"');

const originalFetch = globalThis.fetch;
const originalVersion = process.env.LABER_VERSION;

let cookie: string;
let tags: string[];
let compose: string;
let pinnedEnv: string;
let calls: string[];
let dockerRuns: string[][];

const inspectInfo = (labels: Record<string, string> = {}) =>
  ({
    Image: "sha256:running",
    State: { Running: true },
    Config: {
      Labels: {
        "com.docker.compose.project": "laber",
        "com.docker.compose.service": "laber",
        "com.docker.compose.project.config_files": COMPOSE_PATH,
        ...labels,
      },
      Env: [
        "BETTER_AUTH_SECRET=s3cret=$x",
        "BETTER_AUTH_BASE_URL=https://laber.example.com",
        `HOST_DATA_DIR=${DATA_DIR}`,
        "DATA_DIR=/ignored",
      ],
    },
    Mounts: [{ Type: "bind", Source: DATA_DIR, Destination: DATA_DIR }],
  }) as unknown as ContainerInspectInfo;

const missingContainer = () =>
  Object.assign(new Error("no such container"), { statusCode: 404 });

const isReader = (args: string[]) => !args.includes("-d");
const readState = () =>
  JSON.parse(readFileSync(STATE_PATH, "utf-8")) as UpdateState;

beforeAll(async () => {
  cookie = (await ownerSession()).cookie;
});

beforeEach(() => {
  process.env.LABER_VERSION = "0.9.0";
  rmSync(SYSTEM_DIR, { recursive: true, force: true });
  tags = ["0.8.0", "0.9.0", "0.9.1", "0.10.0", "latest"];
  compose = COMPOSE;
  pinnedEnv = PINNED_ENV;
  calls = [];
  dockerRuns = [];
  globalThis.fetch = (async (input: string | URL) =>
    new URL(String(input)).pathname === "/token"
      ? Response.json({ token: "anonymous" })
      : Response.json({ tags })) as unknown as typeof fetch;
  dockerStub.inspectContainer = async (id) => {
    calls.push(`inspect ${id}`);
    return inspectInfo();
  };
  dockerStub.pullImage = async (image) => {
    calls.push(`pull ${image}`);
  };
  dockerStub.spawnDocker = async (args) => {
    calls.push(isReader(args) ? "read" : "launch");
    dockerRuns.push(args);
    return {
      exitCode: 0,
      stdout: !isReader(args)
        ? ""
        : args.at(-1) === ENV_PATH
          ? pinnedEnv
          : compose,
      stderr: "",
    };
  };
});

afterEach(() => {
  resetDockerStub();
  globalThis.fetch = originalFetch;
  if (originalVersion === undefined) delete process.env.LABER_VERSION;
  else process.env.LABER_VERSION = originalVersion;
});

async function postUpdate(body: unknown = {}) {
  const res = await app.handle(
    jsonReq("/api/system/update", "POST", body, cookie)
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, string>,
  };
}

async function getUpdate() {
  const res = await app.handle(
    req("/api/system/update", { headers: { cookie } })
  );
  return (await res.json()) as {
    update: UpdateState | null;
    logPath: string;
  };
}

function arrangeEnvPin(label: string | undefined = ENV_PATH) {
  compose = ENV_PINNED_COMPOSE;
  dockerStub.inspectContainer = async (id) => {
    calls.push(`inspect ${id}`);
    return inspectInfo(label === undefined ? {} : { [ENV_LABEL]: label });
  };
}

const seedState = (overrides: Partial<UpdateState> = {}) => {
  mkdirSync(SYSTEM_DIR, { recursive: true });
  const state: UpdateState = {
    from: "0.9.0",
    to: "0.10.0",
    startedAt: 1,
    status: "restarting",
    helper: "laber-update-0.10.0-1",
    ...overrides,
  };
  writeUpdateState(SYSTEM_DIR, state);
  return state;
};

describe("rewriteImagePin", () => {
  it("changes only the pin, keeping quotes, comments and other services", () => {
    expect(rewriteImagePin(COMPOSE, "laber", "0.10.0")).toBe(UPDATED);
  });

  it.each([
    ["single quotes", "'ghcr.io/simpros/laber:0.9.0'"],
    ["no quotes", "ghcr.io/simpros/laber:0.9.0"],
    ["CRLF line endings", "ghcr.io/simpros/laber:0.9.0\r"],
  ])("handles %s", (_name, image) => {
    const content = `services:\n  "laber":\n    image: ${image}\n    user: root`;
    expect(rewriteImagePin(content, "laber", "1.0.0")).toBe(
      content.replace("0.9.0", "1.0.0")
    );
  });

  it.each([
    [
      "two image lines",
      "services:\n  laber:\n    image: ghcr.io/simpros/laber:0.9.0\n    image: ghcr.io/simpros/laber:0.9.0\n",
    ],
    [
      "an unpinned image",
      "services:\n  laber:\n    image: ghcr.io/simpros/laber:latest\n",
    ],
    [
      "a pin that belongs to another service",
      "services:\n  laber:\n    build: .\n  other:\n    image: ghcr.io/simpros/laber:0.9.0\n",
    ],
    [
      "a nested image key",
      "services:\n  laber:\n    labels:\n      image: ghcr.io/simpros/laber:0.9.0\n",
    ],
  ])("aborts on %s", (_name, content) => {
    expect(() => rewriteImagePin(content, "laber", "1.0.0")).toThrow(
      "Expected exactly one"
    );
  });
});

describe("rewriteEnvPin", () => {
  it("changes only the pin, keeping quotes, comments and other keys", () => {
    expect(rewriteEnvPin(PINNED_ENV, "0.10.0")).toBe(UPDATED_ENV);
  });

  it.each([
    ["no quotes", "LABER_VERSION=0.9.0"],
    ["single quotes", "LABER_VERSION='0.9.0'"],
    ["an export prefix", "export LABER_VERSION=0.9.0"],
    ["CRLF line endings", "A=1\r\nLABER_VERSION=0.9.0 # pin\r\nB=2\r\n"],
  ])("handles %s", (_name, content) => {
    expect(rewriteEnvPin(content, "1.0.0")).toBe(
      content.replace("0.9.0", "1.0.0")
    );
  });

  it.each([
    ["no pin", "A=1\n#LABER_VERSION=0.9.0\n", "found 0"],
    ["two pins", "LABER_VERSION=0.9.0\nLABER_VERSION=0.9.0\n", "found 2"],
    [
      "a second assignment in another form",
      "LABER_VERSION=0.9.0\nexport LABER_VERSION=latest\n",
      "found 2",
    ],
    ["a tag name", "LABER_VERSION=latest\n", '"LABER_VERSION=latest"'],
    ["an empty value", "LABER_VERSION=\n", '"LABER_VERSION="'],
    ["unbalanced quotes", 'LABER_VERSION="0.9.0\n', "Expected"],
  ])("aborts on %s", (_name, content, message) => {
    expect(() => rewriteEnvPin(content, "1.0.0")).toThrow(message);
  });
});

describe("analyzeCompose", () => {
  const analyze = (image: string) =>
    analyzeCompose(
      `services:\n  laber:\n    image: ${image}\n`,
      COMPOSE_PATH,
      "laber"
    );

  it.each([
    "ghcr.io/simpros/laber:${LABER_VERSION}",
    "ghcr.io/simpros/laber:${LABER_VERSION:?LABER_VERSION is required}",
    "'ghcr.io/simpros/laber:${LABER_VERSION:-0.9.0}'",
    '"ghcr.io/simpros/laber:${LABER_VERSION}"',
  ])("accepts the env pin %s", (image) => {
    expect(analyze(image)).toEqual({
      pinMode: "env",
      keys: ["LABER_VERSION"],
    });
  });

  it("accepts a literal pin", () => {
    expect(analyze("ghcr.io/simpros/laber:0.9.0")).toEqual({
      pinMode: "literal",
      keys: [],
    });
  });

  it.each([
    "ghcr.io/simpros/laber:${OTHER_VERSION}",
    "ghcr.io/simpros/laber:${LABER_VERSION}-debug",
    "ghcr.io/simpros/laber:v${LABER_VERSION}",
    "ghcr.io/simpros/laber:${LABER_VERSION:+0.9.0}",
    "ghcr.io/simpros/laber:${LABER_VERSION:-${OTHER}}",
    "ghcr.io/other/laber:${LABER_VERSION}",
    "${IMAGE}:${LABER_VERSION}",
  ])("refuses %s", (image) => {
    expect(() => analyze(image)).toThrow("not pinned");
  });
});

describe("interpolation env", () => {
  it("finds references in defaults and alternatives, not escapes", () => {
    expect(
      collectInterpolationKeys({
        a: "${A:-${B}}",
        b: ["$C", "$$D", { c: "${E:+${F}}" }],
      }).sort()
    ).toEqual(["A", "B", "C", "E", "F"]);
  });

  const keys = ["ROOT_DOMAIN", "BETTER_AUTH_SECRET", "LABER_DATA_DIR"];
  const containerEnv = {
    BETTER_AUTH_SECRET: "secret",
    BETTER_AUTH_BASE_URL: "https://laber.home.example.com",
    HOST_DATA_DIR: "/opt/laber/data",
    DATA_DIR: "/data",
  };

  it("derives values from the container env", () => {
    expect(deriveInterpolationEnv(keys, containerEnv)).toEqual({
      ROOT_DOMAIN: "home.example.com",
      BETTER_AUTH_SECRET: "secret",
      LABER_DATA_DIR: "/opt/laber/data",
    });
  });

  it("falls back to DATA_DIR and returns only referenced keys", () => {
    expect(
      deriveInterpolationEnv(["LABER_DATA_DIR"], {
        ...containerEnv,
        HOST_DATA_DIR: undefined,
      })
    ).toEqual({ LABER_DATA_DIR: "/data" });
  });

  it("takes LABER_VERSION from the target version only", () => {
    expect(
      deriveInterpolationEnv(["LABER_VERSION"], containerEnv, "0.10.0")
    ).toEqual({ LABER_VERSION: "0.10.0" });
    expect(() =>
      deriveInterpolationEnv(["LABER_VERSION"], {
        ...containerEnv,
        LABER_VERSION: "0.9.0",
      })
    ).toThrow("${LABER_VERSION}");
  });

  it.each([
    ["another key", ["OTHER"], {}, "${OTHER}"],
    [
      "a base URL without the laber prefix",
      ["ROOT_DOMAIN"],
      { BETTER_AUTH_BASE_URL: "http://localhost:3001" },
      "${ROOT_DOMAIN}",
    ],
    [
      "a line break",
      ["BETTER_AUTH_SECRET"],
      { BETTER_AUTH_SECRET: "a\nROOT_DOMAIN=evil" },
      "line break",
    ],
  ])("refuses %s", (_name, wanted, overrides, message) => {
    expect(() =>
      deriveInterpolationEnv(wanted, { ...containerEnv, ...overrides })
    ).toThrow(message);
  });
});

describe("POST /api/system/update", () => {
  it("pulls, writes the env file and launches the helper", async () => {
    let env = "";
    let mode = 0;
    const run = dockerStub.spawnDocker;
    dockerStub.spawnDocker = async (args) => {
      if (!isReader(args)) {
        const envFile = join(SYSTEM_DIR, "update-0.10.0.env");
        env = readFileSync(envFile, "utf-8");
        mode = statSync(envFile).mode & 0o777;
        expect(readState().status).toBe("restarting");
      }
      return run(args);
    };

    expect(await postUpdate()).toEqual({
      status: 202,
      body: { from: "0.9.0", to: "0.10.0" },
    });
    expect(calls).toEqual([
      `inspect ${hostname()}`,
      "read",
      "pull ghcr.io/simpros/laber:0.10.0",
      "launch",
    ]);
    expect(env.trim().split("\n").sort()).toEqual([
      'BETTER_AUTH_SECRET="s3cret=$$x"',
      `LABER_DATA_DIR=${DATA_DIR}`,
      "ROOT_DOMAIN=example.com",
    ]);
    expect(mode).toBe(0o600);

    const state = readState();
    expect(state).toEqual({
      from: "0.9.0",
      to: "0.10.0",
      startedAt: expect.any(Number),
      status: "restarting",
      helper: `laber-update-0.10.0-${state.startedAt}`,
      pinMode: "literal",
    });

    const args = dockerRuns[1]!;
    const script = join(SYSTEM_DIR, "update-helper.ts");
    expect(args.slice(0, -1)).toEqual([
      "run",
      "-d",
      "--rm",
      "--name",
      state.helper,
      "--user",
      "0:0",
      "--mount",
      "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
      "--mount",
      "type=bind,src=/srv/homelab/laber,dst=/srv/homelab/laber",
      "--mount",
      `type=bind,src=${DATA_DIR},dst=${DATA_DIR}`,
      "--entrypoint",
      "bun",
      "ghcr.io/simpros/laber:0.10.0",
      script,
    ]);
    expect(JSON.parse(args.at(-1)!)).toEqual({
      composePath: COMPOSE_PATH,
      project: "laber",
      service: "laber",
      to: "0.10.0",
      envFile: join(SYSTEM_DIR, "update-0.10.0.env"),
      systemDir: SYSTEM_DIR,
      pinMode: "literal",
    });
    expect(args.join(" ")).not.toContain("s3cret");
    expect(existsSync(script)).toBe(true);
  });

  it("hands an env pin over to the helper", async () => {
    arrangeEnvPin();
    expect((await postUpdate()).status).toBe(202);
    expect(calls).toEqual([
      `inspect ${hostname()}`,
      "read",
      "read",
      "pull ghcr.io/simpros/laber:0.10.0",
      "launch",
    ]);
    const envFile = join(SYSTEM_DIR, "update-0.10.0.env");
    expect(JSON.parse(readFileSync(envFile, "utf-8"))).toEqual({
      LABER_VERSION: "0.10.0",
      LABER_DATA_DIR: DATA_DIR,
      BETTER_AUTH_SECRET: "s3cret=$x",
      ROOT_DOMAIN: "example.com",
    });
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(readState().pinMode).toBe("env");
    const args = dockerRuns[2]!;
    expect(args).toContain(
      "type=bind,src=/srv/homelab/laber,dst=/srv/homelab/laber"
    );
    expect(JSON.parse(args.at(-1)!)).toEqual({
      composePath: COMPOSE_PATH,
      project: "laber",
      service: "laber",
      to: "0.10.0",
      envFile,
      systemDir: SYSTEM_DIR,
      pinMode: "env",
      pinnedEnvFile: ENV_PATH,
    });
    expect(args.join(" ")).not.toContain("s3cret");
  });

  it.each<[string, string, string?]>([
    ["a list entry", "    environment:\n      - BETTER_AUTH_SECRET\n"],
    ["a null map entry", "    environment:\n      BETTER_AUTH_SECRET:\n"],
    [
      "a merged map entry",
      "    environment:\n      <<: *shared\n",
      "x-shared: &shared\n  BETTER_AUTH_SECRET:\n",
    ],
    [
      "a secret source",
      "secrets:\n  auth:\n    environment: BETTER_AUTH_SECRET\n",
    ],
    [
      "a config source",
      "configs:\n  auth:\n    environment: BETTER_AUTH_SECRET\n",
    ],
  ])(
    "hands over a variable named by %s",
    async (_name, after, before = "") => {
      compose = `${before}services:\n  laber:\n    image: ghcr.io/simpros/laber:0.9.0\n${after}`;
      let env = "";
      const run = dockerStub.spawnDocker;
      dockerStub.spawnDocker = async (args) => {
        if (!isReader(args)) {
          env = readFileSync(
            join(SYSTEM_DIR, "update-0.10.0.env"),
            "utf-8"
          );
        }
        return run(args);
      };
      expect((await postUpdate()).status).toBe(202);
      expect(env).toBe('BETTER_AUTH_SECRET="s3cret=$$x"\n');
    }
  );

  it("accepts a published version that is not the latest", async () => {
    expect((await postUpdate({ version: "0.9.1" })).body.to).toBe("0.9.1");
  });

  it.each<[string, unknown, number, string]>([
    ["a tag name", { version: "latest" }, 400, "must look like"],
    ["an image", { version: "evil/x:1.0.0" }, 400, "must look like"],
    ["a line break", { version: "0.10.0\n" }, 400, "must look like"],
    ["a non-string", { version: 1 }, 422, "validation"],
    ["an unpublished version", { version: "9.9.9" }, 400, "not published"],
    ["the running version", { version: "0.9.0" }, 400, "not newer"],
    ["an older version", { version: "0.8.0" }, 400, "not newer"],
  ])(
    "rejects %s without side effects",
    async (_name, body, status, error) => {
      const res = await postUpdate(body);
      expect(res.status).toBe(status);
      if (status === 422) expect(res.body.code).toBe(error);
      else expect(res.body.detail).toContain(error);
      expect(calls).toEqual([]);
      expect(existsSync(SYSTEM_DIR)).toBe(false);
    }
  );

  it("rejects an update when there is no newer release", async () => {
    tags = ["0.9.0"];
    expect((await postUpdate()).status).toBe(400);
    tags = ["latest"];
    expect((await postUpdate()).status).toBe(400);
    process.env.LABER_VERSION = "dev";
    tags = ["0.10.0"];
    expect((await postUpdate()).status).toBe(400);
    expect(calls).toEqual([]);
    expect(existsSync(SYSTEM_DIR)).toBe(false);
  });

  it("rejects when the registry cannot confirm the version", async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 503 })) as unknown as typeof fetch;
    const res = await postUpdate({ version: "0.10.0" });
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain("Registry responded with 503");
    expect(calls).toEqual([]);
  });

  it.each<[string, () => void, string[]]>([
    [
      "no env file label",
      () => {
        compose = ENV_PINNED_COMPOSE;
      },
      ["not started with --env-file"],
    ],
    [
      "a relative env file path",
      () => arrangeEnvPin("laber/environment.env"),
      ["laber/environment.env is relative"],
    ],
    [
      "an env file outside the compose directory",
      () => arrangeEnvPin("/srv/homelab/laber/../environment.env"),
      ["/srv/homelab/environment.env", "outside /srv/homelab/laber"],
    ],
    [
      "several env files",
      () => arrangeEnvPin(`${ENV_PATH},/srv/homelab/laber/b.env`),
      ["more than one --env-file"],
    ],
    [
      "a missing LABER_VERSION",
      () => {
        arrangeEnvPin();
        pinnedEnv = "ROOT_DOMAIN=example.com\n";
      },
      ["running version 0.9.0", "found 0"],
    ],
    [
      "a duplicate LABER_VERSION",
      () => {
        arrangeEnvPin();
        pinnedEnv = `${PINNED_ENV}LABER_VERSION=0.9.0\n`;
      },
      ["running version 0.9.0", "found 2"],
    ],
    [
      "a LABER_VERSION that is not a release",
      () => {
        arrangeEnvPin();
        pinnedEnv = "LABER_VERSION=latest\n";
      },
      ["running version 0.9.0", "LABER_VERSION=latest"],
    ],
    [
      "a LABER_VERSION other than the running one",
      () => {
        arrangeEnvPin();
        pinnedEnv = "LABER_VERSION=0.8.0\n";
      },
      ["LABER_VERSION to 0.8.0", "running version is 0.9.0"],
    ],
  ])("refuses an env pin with %s", async (_name, arrange, reasons) => {
    arrange();
    const res = await postUpdate();
    expect(res.status).toBe(500);
    for (const reason of [...reasons, "Update it on the host instead"]) {
      expect(res.body.detail).toContain(reason);
    }
    expect(calls.some((call) => /^(pull|launch)/.test(call))).toBe(false);
    expect(existsSync(SYSTEM_DIR)).toBe(false);
  });

  it.each<[string, () => void, string]>([
    [
      "no container",
      () => {
        dockerStub.inspectContainer = async () => {
          throw missingContainer();
        };
      },
      "container was not found",
    ],
    [
      "no compose labels",
      () => {
        dockerStub.inspectContainer = async () =>
          inspectInfo({ "com.docker.compose.project": "" });
      },
      "not started by docker compose",
    ],
    [
      "several compose files",
      () => {
        dockerStub.inspectContainer = async () =>
          inspectInfo({
            "com.docker.compose.project.config_files": "/a.yaml,/b.yaml",
          });
      },
      "more than one compose file",
    ],
    [
      "a data dir on a different host path",
      () => {
        dockerStub.inspectContainer = async () => ({
          ...inspectInfo(),
          Mounts: [],
        });
      },
      "not mounted from the same path",
    ],
    [
      "an unreadable compose file",
      () => {
        dockerStub.spawnDocker = async () => ({
          exitCode: 125,
          stdout: "",
          stderr: "bind source path does not exist",
        });
      },
      "bind source path does not exist",
    ],
    [
      "an unpinned image",
      () => {
        compose =
          "services:\n  laber:\n    image: ghcr.io/simpros/laber:latest\n";
      },
      "not pinned",
    ],
    [
      "a missing service",
      () => {
        compose = "services:\n  other:\n    image: x\n";
      },
      'no service "laber"',
    ],
    [
      "a pin it cannot edit",
      () => {
        compose =
          "services: { laber: { image: ghcr.io/simpros/laber:0.9.0 } }";
      },
      "Expected exactly one",
    ],
    [
      "an included compose file",
      () => {
        compose = `include: [other.yaml]\n${COMPOSE}`;
      },
      "pulls in other compose files",
    ],
    [
      "an env_file",
      () => {
        compose =
          "services:\n  laber:\n    image: ghcr.io/simpros/laber:0.9.0\n    env_file: app.env\n";
      },
      "uses env_file",
    ],
    [
      "a merged env_file",
      () => {
        compose =
          "x-env: &env\n  env_file: [app.env]\nservices:\n  laber:\n    <<: *env\n    image: ghcr.io/simpros/laber:0.9.0\n";
      },
      "uses env_file",
    ],
    [
      "a variable it cannot derive",
      () => {
        compose = `${COMPOSE}    name: \${NETWORK:-main}\n`;
      },
      "${NETWORK}",
    ],
    [
      "a passed-through list entry it cannot derive",
      () => {
        compose =
          "services:\n  laber:\n    image: ghcr.io/simpros/laber:0.9.0\n    environment:\n      - TZ=UTC\n      - SMTP_PASSWORD\n";
      },
      "${SMTP_PASSWORD}",
    ],
    [
      "a passed-through map entry it cannot derive",
      () => {
        compose = COMPOSE.replace(
          "      PRICE:",
          "      SMTP_PASSWORD:\n      PRICE:"
        );
      },
      "${SMTP_PASSWORD}",
    ],
    [
      "a secret source it cannot derive",
      () => {
        compose = `${COMPOSE}secrets:\n  smtp:\n    environment: SMTP_PASSWORD\n`;
      },
      "${SMTP_PASSWORD}",
    ],
    [
      "a config source it cannot derive",
      () => {
        compose = `${COMPOSE}configs:\n  smtp:\n    environment: SMTP_PASSWORD\n`;
      },
      "${SMTP_PASSWORD}",
    ],
  ])(
    "asks for a host-side update on %s",
    async (_name, arrange, reason) => {
      arrange();
      const res = await postUpdate();
      expect(res.status).toBe(500);
      expect(res.body.detail).toContain(reason);
      expect(res.body.detail).toContain("Update it on the host instead");
      expect(calls.some((call) => /^(pull|launch)/.test(call))).toBe(
        false
      );
      expect(existsSync(SYSTEM_DIR)).toBe(false);
    }
  );

  it("launches nothing when the pull fails, and allows a retry", async () => {
    const pull = dockerStub.pullImage;
    dockerStub.pullImage = async () => {
      throw new Error("manifest unknown");
    };
    const res = await postUpdate();
    expect(res.status).toBe(500);
    expect(res.body.detail).toContain("manifest unknown");
    expect(calls).not.toContain("launch");
    expect(readState()).toMatchObject({
      status: "failed",
      finishedAt: expect.any(Number),
      error: expect.stringContaining("manifest unknown"),
    });

    dockerStub.pullImage = pull;
    expect((await postUpdate()).status).toBe(202);
  });

  it("removes the env file when the helper does not start", async () => {
    const run = dockerStub.spawnDocker;
    dockerStub.spawnDocker = async (args) =>
      isReader(args)
        ? run(args)
        : { exitCode: 125, stdout: "", stderr: "no space left" };
    expect((await postUpdate()).body.detail).toContain("no space left");
    expect(existsSync(join(SYSTEM_DIR, "update-0.10.0.env"))).toBe(false);
    expect(readState().status).toBe("failed");
  });

  it("allows one update at a time", async () => {
    let finishPull!: () => void;
    const pulling = new Promise<void>((started) => {
      dockerStub.pullImage = () => {
        started();
        return new Promise((resolve) => (finishPull = resolve));
      };
    });
    const first = postUpdate();
    await pulling;
    expect((await getUpdate()).update?.status).toBe("pulling");
    expect((await postUpdate()).status).toBe(409);
    finishPull();
    expect((await first).status).toBe(202);
    // The helper container is still running.
    expect((await postUpdate()).status).toBe(409);
    expect(calls.filter((call) => call === "launch")).toHaveLength(1);
  });
});

describe("GET /api/system/update", () => {
  it("reports no update before the first one", async () => {
    expect(await getUpdate()).toEqual({
      update: null,
      logPath: join(SYSTEM_DIR, "update.log"),
    });
  });

  it("keeps an update in flight while its helper runs", async () => {
    const state = seedState();
    expect((await getUpdate()).update).toEqual(state);
    expect(calls).toEqual([`inspect ${state.helper}`]);
    expect((await postUpdate()).status).toBe(409);
  });

  it("stays in flight when Docker cannot be asked", async () => {
    const state = seedState();
    dockerStub.inspectContainer = async () => {
      throw new Error("socket unavailable");
    };
    expect((await getUpdate()).update).toEqual(state);
  });

  it.each(["pulling", "restarting"] as const)(
    "reports a %s update nobody is running as interrupted",
    async (status) => {
      seedState({ status });
      dockerStub.inspectContainer = async (id) => {
        if (id === hostname()) return inspectInfo();
        throw missingContainer();
      };
      expect((await getUpdate()).update).toMatchObject({
        status: "failed",
        error: expect.stringContaining("interrupted"),
      });
      expect((await postUpdate()).status).toBe(202);
    }
  );
});

describe("GET /api/system/update/pin", () => {
  const getPin = async () => {
    const res = await app.handle(
      req("/api/system/update/pin", { headers: { cookie } })
    );
    return (await res.json()) as unknown;
  };

  it("names the pin mode, or null when laber cannot update itself", async () => {
    expect(await getPin()).toEqual({ pinMode: "literal" });
    arrangeEnvPin();
    expect(await getPin()).toEqual({ pinMode: "env" });
    compose = "services: {}\n";
    expect(await getPin()).toEqual({ pinMode: null });
    expect(existsSync(SYSTEM_DIR)).toBe(false);
  });
});

describe("applyUpdate", () => {
  let plan: UpdatePlan;
  let commands: string[][];

  beforeEach(() => {
    seedState();
    plan = {
      composePath: join(SYSTEM_DIR, "docker-compose.yaml"),
      project: "laber",
      service: "laber",
      to: "0.10.0",
      envFile: join(SYSTEM_DIR, "update-0.10.0.env"),
      systemDir: SYSTEM_DIR,
      pinMode: "literal",
    };
    commands = [];
    writeFileSync(plan.composePath, COMPOSE);
    writeFileSync(plan.envFile, "ROOT_DOMAIN=example.com\n");
  });

  const pin = () => readFileSync(plan.composePath, "utf-8");
  const log = () => readFileSync(join(SYSTEM_DIR, "update.log"), "utf-8");

  it("rewrites the pin, recreates the service and records success", async () => {
    const ok = await applyUpdate(plan, async (args, onOutput) => {
      commands.push(args);
      expect(readState().status).toBe("restarting");
      expect(pin()).toBe(args.includes("up") ? UPDATED : COMPOSE);
      onOutput("compose output\n");
      return 0;
    });
    expect(ok).toBe(true);
    const base = [
      "-f",
      plan.composePath,
      "--project-name",
      "laber",
      "--env-file",
      plan.envFile,
    ];
    expect(commands).toEqual([
      [...base, "config", "--quiet"],
      [...base, "up", "-d", "--no-deps", "laber"],
    ]);
    expect(readState()).toMatchObject({
      status: "succeeded",
      finishedAt: expect.any(Number),
    });
    expect(log()).toContain("compose output\nexit code 0\n");
    expect(existsSync(plan.envFile)).toBe(false);
  });

  it("leaves the pin alone when compose rejects the file", async () => {
    expect(await applyUpdate(plan, async () => 15)).toBe(false);
    expect(pin()).toBe(COMPOSE);
    expect(readState()).toMatchObject({
      status: "failed",
      error: "docker compose config failed with exit code 15",
    });
    expect(log()).toContain("exit code 15");
    expect(existsSync(plan.envFile)).toBe(false);
  });

  it("records a failed recreate", async () => {
    expect(
      await applyUpdate(plan, async (args) =>
        args.includes("up") ? 1 : 0
      )
    ).toBe(false);
    expect(readState()).toMatchObject({
      status: "failed",
      error: "docker compose up failed with exit code 1",
    });
  });

  describe("with an env pin", () => {
    const values = { LABER_VERSION: "0.10.0", ROOT_DOMAIN: "example.com" };
    let pinnedEnvFile: string;

    beforeEach(() => {
      pinnedEnvFile = join(SYSTEM_DIR, "environment.env");
      plan = { ...plan, pinMode: "env", pinnedEnvFile };
      writeFileSync(plan.composePath, ENV_PINNED_COMPOSE);
      writeFileSync(plan.envFile, JSON.stringify(values));
      writeFileSync(pinnedEnvFile, PINNED_ENV, { mode: 0o600 });
    });

    const envPin = () => readFileSync(pinnedEnvFile, "utf-8");
    const tempFiles = () =>
      readdirSync(SYSTEM_DIR).filter((name) => name.endsWith(".tmp"));

    it("rewrites only LABER_VERSION, between config and up", async () => {
      const ok = await applyUpdate(plan, async (args, _onOutput, env) => {
        commands.push(args);
        expect(env).toEqual(values);
        expect(envPin()).toBe(
          args.includes("up") ? UPDATED_ENV : PINNED_ENV
        );
        return 0;
      });
      expect(ok).toBe(true);
      // The new container's label must name the owner's file.
      const base = [
        "-f",
        plan.composePath,
        "--project-name",
        "laber",
        "--env-file",
        pinnedEnvFile,
      ];
      expect(commands).toEqual([
        [...base, "config", "--quiet"],
        [...base, "up", "-d", "--no-deps", "laber"],
      ]);
      expect(pin()).toBe(ENV_PINNED_COMPOSE);
      expect(statSync(pinnedEnvFile).mode & 0o777).toBe(0o600);
      expect(tempFiles()).toEqual([]);
      expect(existsSync(plan.envFile)).toBe(false);
      expect(readState().status).toBe("succeeded");
    });

    it("keeps the file mode and a symlink", async () => {
      const link = join(SYSTEM_DIR, "link.env");
      chmodSync(pinnedEnvFile, 0o640);
      symlinkSync(pinnedEnvFile, link);
      await applyUpdate(
        { ...plan, pinMode: "env", pinnedEnvFile: link },
        async () => 0
      );
      expect(envPin()).toBe(UPDATED_ENV);
      expect(statSync(pinnedEnvFile).mode & 0o777).toBe(0o640);
      expect(readFileSync(link, "utf-8")).toBe(UPDATED_ENV);
    });

    it("changes neither file when compose rejects them", async () => {
      expect(await applyUpdate(plan, async () => 15)).toBe(false);
      expect(pin()).toBe(ENV_PINNED_COMPOSE);
      expect(envPin()).toBe(PINNED_ENV);
      expect(readState().status).toBe("failed");
      expect(existsSync(plan.envFile)).toBe(false);
    });

    it("does not recreate the service when the pin is ambiguous", async () => {
      const ambiguous = `${PINNED_ENV}LABER_VERSION=0.9.0\n`;
      writeFileSync(pinnedEnvFile, ambiguous);
      const ok = await applyUpdate(plan, async (args) => {
        commands.push(args);
        return 0;
      });
      expect(ok).toBe(false);
      expect(commands).toHaveLength(1);
      expect(envPin()).toBe(ambiguous);
      expect(tempFiles()).toEqual([]);
      expect(readState().error).toContain("found 2");
    });

    it("records a failed recreate and keeps the new pin", async () => {
      const ok = await applyUpdate(plan, async (args) =>
        args.includes("up") ? 1 : 0
      );
      expect(ok).toBe(false);
      expect(envPin()).toBe(UPDATED_ENV);
      expect(readState().status).toBe("failed");
    });
  });
});
