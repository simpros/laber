import "../setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { parseComposeDocument } from "../../src/libs/compose-parse";
import {
  forgetImageCheck,
  getNewerImages,
  listCheckableImages,
  setUpstreamDigestResolver,
  type ServiceImage,
} from "../../src/libs/image-updates";
import { formatImageRef } from "../../src/libs/registry";
import type { HostRow } from "../../src/libs/ssh-host";
import { dockerStub, resetDockerStub } from "../docker-stub";
import { rejectSsh, stubSsh } from "../ssh-stub";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const OLD = digest("a");
const NEW = digest("b");

const WEB: ServiceImage = {
  service: "web",
  image: "docker.io/library/nginx:1",
};
const CACHE: ServiceImage = {
  service: "cache",
  image: "ghcr.io/acme/redis:7",
};

let stackId = "";
let local: Record<string, string[]>;
let upstream: Record<string, string>;
let asked: string[];

beforeEach(() => {
  stackId = crypto.randomUUID();
  local = {
    [WEB.image]: [`nginx@${OLD}`],
    [CACHE.image]: [`ghcr.io/acme/redis@${OLD}`],
  };
  upstream = { [WEB.image]: OLD, [CACHE.image]: OLD };
  asked = [];
  dockerStub.inspectImage = async (image) => {
    if (!local[image]) throw new Error("No such image");
    return { repoTags: [], repoDigests: local[image] };
  };
  setUpstreamDigestResolver(async (ref) => {
    const image = formatImageRef(ref);
    asked.push(image);
    if (!upstream[image]) throw new Error("Registry responded with 401");
    return upstream[image];
  });
});

afterEach(() => {
  setSystemTime();
  resetDockerStub();
  rejectSsh();
  setUpstreamDigestResolver(null);
});

const check = (
  images = [WEB, CACHE],
  { host = null as HostRow | null, refresh = true } = {}
) => getNewerImages({ stackId, host, images }, { refresh });

const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

describe("listCheckableImages", () => {
  const list = (
    services: string,
    env: Record<string, string> | null = {},
    extensions = ""
  ) =>
    listCheckableImages(
      parseComposeDocument(`${extensions}\nservices:\n${services}`).doc,
      { projectName: "shop", env }
    );

  it("skips built, digest-pinned, image-less and not re-pulled services", () => {
    expect(
      list(
        [
          "  web: { image: nginx:1 }",
          "  built: { image: app:1, build: . }",
          "  only_build: { build: . }",
          `  pinned: { image: "nginx:1@${OLD}" }`,
          "  local: { image: app:1, pull_policy: never }",
          "  missing: { image: app:1, pull_policy: missing }",
          "  if_not_present: { image: app:1, pull_policy: if_not_present }",
          '  empty: { image: "" }',
        ].join("\n"),
        {}
      )
    ).toEqual([WEB]);
  });

  it("interpolates variables and skips references it cannot resolve", () => {
    const services = [
      '  web: { image: "nginx:${TAG:-1}" }',
      '  unset: { image: "nginx:${NOPE}" }',
      '  required: { image: "nginx:${NOPE:?}" }',
      "  plain: { image: nginx:1 }",
    ].join("\n");
    const plain = { ...WEB, service: "plain" };
    expect(list(services, { TAG: "2" })).toEqual([
      { service: "web", image: "docker.io/library/nginx:2" },
      plain,
    ]);
    expect(list(services, null)).toEqual([plain]);
  });

  it("skips services that use an image another service builds", () => {
    expect(
      list(
        [
          "  before: { image: acme/app }",
          '  app: { image: "acme/app:${TAG:-latest}", build: . }',
          "  worker: { image: docker.io/acme/app:latest }",
          "  unnamed: { build: . }",
          "  consumer: { image: shop-unnamed }",
          "  web: { image: nginx:1 }",
        ].join("\n")
      )
    ).toEqual([WEB]);
  });

  it("claims nothing while the name of a built image is unknown", () => {
    const web = "  web: { image: nginx:1 }\n";
    const app = '  app: { image: "${APP}", build: . }';
    expect(list(web + app, null)).toEqual([]);
    expect(list(web + app, { APP: "acme/app" })).toEqual([WEB]);
    expect(
      list(`${web}  app: { extends: { file: base.yml, service: app } }`)
    ).toEqual([]);
  });

  it("applies merge keys", () => {
    const extensions = [
      "x-built: &built { image: acme/app:1, build: . }",
      "x-kept: &kept { pull_policy: never }",
      "x-nested: &nested { <<: *kept, image: nginx:1 }",
      "x-web: &web { image: nginx:1 }",
      "x-other: &other { image: nginx:2 }",
    ].join("\n");
    expect(
      list(
        [
          "  app: { <<: *built }",
          "  worker: { image: acme/app:1 }",
          "  kept: { <<: *kept, image: nginx:1 }",
          "  nested: { <<: *nested }",
          "  web: { <<: [*web, *other] }",
          "  own: { <<: *other, image: nginx:1 }",
        ].join("\n"),
        {},
        extensions
      )
    ).toEqual([WEB, { ...WEB, service: "own" }]);
  });

  it("skips services that a redeploy may not pull", () => {
    expect(
      list(
        [
          "  web: { image: nginx:1 }",
          '  policy: { image: nginx:1, pull_policy: "${P:-missing}" }',
          "  profile: { image: nginx:1, profiles: [debug] }",
          "  extended: { image: app:1, extends: { service: web } }",
        ].join("\n")
      )
    ).toEqual([WEB]);
  });
});

describe("getNewerImages", () => {
  it("names only services whose upstream digest differs", async () => {
    expect(await check()).toEqual([]);
    upstream[CACHE.image] = NEW;
    forgetImageCheck(stackId);
    expect(await check()).toEqual(["cache"]);
  });

  it("accepts any digest the host recorded for the repository", async () => {
    upstream[WEB.image] = NEW;
    local[WEB.image] = [`nginx@${OLD}`, `nginx@${NEW}`];
    expect(await check([WEB])).toEqual([]);
  });

  it("asks no registry about an image it cannot compare", async () => {
    upstream = { [WEB.image]: NEW, [CACHE.image]: NEW };
    delete local[WEB.image];
    local[CACHE.image] = [`mirror.example/redis@${OLD}`];
    expect(await check()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("claims nothing on a registry error and still reports the others", async () => {
    delete upstream[WEB.image];
    upstream[CACHE.image] = NEW;
    expect(await check()).toEqual(["cache"]);
  });

  it("caches for the TTL, failures included", async () => {
    delete upstream[WEB.image];
    expect(await check([WEB])).toEqual([]);
    upstream[WEB.image] = NEW;
    later(9 * 60_000);
    expect(await check([WEB])).toEqual([]);
    expect(asked).toHaveLength(1);
    later(2 * 60_000);
    expect(await check([WEB])).toEqual(["web"]);
    expect(asked).toHaveLength(2);
  });

  it("keeps a claim through a registry failure only for the same local image", async () => {
    upstream[WEB.image] = NEW;
    expect(await check([WEB])).toEqual(["web"]);
    delete upstream[WEB.image];
    later(11 * 60_000);
    expect(await check([WEB])).toEqual(["web"]);
    local[WEB.image] = [`nginx@${NEW}`];
    later(11 * 60_000);
    expect(await check([WEB])).toEqual([]);
  });

  it("shares one check between concurrent requests and one image", async () => {
    upstream[WEB.image] = NEW;
    const images = [WEB, { ...WEB, service: "web2" }];
    const results = await Promise.all([check(images), check(images)]);
    expect(results).toEqual([
      ["web", "web2"],
      ["web", "web2"],
    ]);
    expect(asked).toHaveLength(1);
  });

  it("only reads the cache without refresh and drops it for other images", async () => {
    upstream[WEB.image] = NEW;
    expect(await check([WEB], { refresh: false })).toEqual([]);
    expect(asked).toEqual([]);
    await check([WEB]);
    expect(await check([WEB], { refresh: false })).toEqual(["web"]);
    expect(await check([CACHE], { refresh: false })).toEqual([]);
  });

  it("discards a check that a pull overtook", async () => {
    const answer = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    setUpstreamDigestResolver(() => {
      started.resolve();
      return answer.promise;
    });
    const running = check([WEB]);
    await started.promise;
    forgetImageCheck(stackId);
    answer.resolve(NEW);
    expect(await running).toEqual([]);
    expect(await check([WEB], { refresh: false })).toEqual([]);
  });

  it("gives up on a silent registry or daemon within the budget", async () => {
    const never = new Promise<never>(() => {});
    upstream[CACHE.image] = NEW;
    setUpstreamDigestResolver((ref) =>
      ref.registry === "docker.io" ? never : Promise.resolve(NEW)
    );
    const started = performance.now();
    const silentRegistry = check();
    const id = stackId;
    stackId = crypto.randomUUID();
    dockerStub.inspectImage = () => never;
    const silentDaemon = check();
    expect(await silentRegistry).toEqual(["cache"]);
    expect(await silentDaemon).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5_500);

    stackId = id;
    const cached = performance.now();
    expect(await check()).toEqual(["cache"]);
    expect(performance.now() - cached).toBeLessThan(500);
  });
});

describe("external hosts", () => {
  const host: HostRow = {
    id: "host-1",
    name: "nas",
    sshHost: "nas.example",
    sshPort: 22,
    sshUser: "deploy",
    sshPrivateKey: null,
    remoteRoot: "/opt/laber",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it("compares the host's images, even when some are missing", async () => {
    upstream = { [WEB.image]: NEW, [CACHE.image]: NEW };
    const ssh = stubSsh(() => ({
      stdout: `${JSON.stringify({ repoTags: ["nginx:1"], repoDigests: [`nginx@${OLD}`] })}\n`,
      stderr: "Error: No such image: ghcr.io/acme/redis:7\n",
      exitCode: 1,
    }));
    expect(await check([WEB, CACHE], { host })).toEqual(["web"]);
    expect(ssh.dockerCommands()).toEqual([
      `docker image inspect --format {"repoTags":{{json .RepoTags}},"repoDigests":{{json .RepoDigests}}} ${WEB.image} ${CACHE.image}`,
    ]);
    expect(asked).toEqual([WEB.image]);
  });

  it("claims nothing for an unreachable host", async () => {
    upstream[WEB.image] = NEW;
    stubSsh(() => ({ stderr: "Connection refused", exitCode: 255 }));
    expect(await check([WEB], { host })).toEqual([]);
    expect(asked).toEqual([]);
  });
});
