import "../setup";
import { afterEach, describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { db, coreConfig } from "@laber/db";
import { buildCoreCompose } from "../../src/routes/core/core-compose";
import {
  CORE_NETWORK,
  DEFAULT_HOST_DATA_DIR,
  getCoreDynamicDir,
} from "../../src/libs/core-identity";
import {
  deployCore,
  saveCoreConfig,
  type CoreConfig,
} from "../../src/routes/core/service";
import { dockerStub, resetDockerStub } from "../docker-stub";
import { TEST_DATA_DIR } from "../setup";
import { parse, stringify } from "yaml";

const minimalConfig: CoreConfig = {
  rootDomain: "example.com",
  cfDnsApiToken: "test-token-123",
};

const DYNAMIC_DIR = "/test-data/core/dynamic";

const withHostDataDir = <T>(value: string | undefined, fn: () => T): T => {
  const previous = process.env.HOST_DATA_DIR;
  if (value === undefined) delete process.env.HOST_DATA_DIR;
  else process.env.HOST_DATA_DIR = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.HOST_DATA_DIR;
    else process.env.HOST_DATA_DIR = previous;
  }
};

const getCoreComposeContent = (config: CoreConfig) =>
  stringify(buildCoreCompose(config, DYNAMIC_DIR).compose);

describe("getCoreComposeContent", () => {
  describe("base config with minimal required fields", () => {
    it("returns valid YAML", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed).toBeDefined();
      expect(parsed.services).toBeDefined();
    });

    it("includes the reverse-proxy service", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
    });

    it("uses traefik:v3.8.2 image", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].image).toBe(
        "traefik:v3.8.2"
      );
    });

    it("sets container name to laber-reverse-proxy", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].container_name).toBe(
        "laber-reverse-proxy"
      );
    });

    it("sets restart policy to unless-stopped", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].restart).toBe(
        "unless-stopped"
      );
    });

    it("sets no-new-privileges security opt", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].security_opt).toEqual([
        "no-new-privileges:true",
      ]);
    });

    it("emits only the reverse-proxy service", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(Object.keys(parsed.services)).toEqual(["reverse-proxy"]);
    });
  });

  describe("ports", () => {
    it("exposes port 80", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].ports).toContain("80:80");
    });

    it("exposes port 443", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].ports).toContain("443:443");
    });

    it("does not publish port 8080", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].ports).toEqual([
        "80:80",
        "443:443",
      ]);
      expect(parsed.services["reverse-proxy"].ports).not.toContain(
        "8080:8080"
      );
    });
  });

  describe("volumes", () => {
    it("mounts docker socket as read-only", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].volumes).toContain(
        "/var/run/docker.sock:/var/run/docker.sock:ro"
      );
    });

    it("mounts acme volume", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].volumes).toContain(
        "acme:/etc/traefik/acme"
      );
    });

    it("mounts traefik volume", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].volumes).toContain(
        "traefik:/config"
      );
    });

    it("mounts the dynamic config host directory", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].volumes).toContain(
        `${DYNAMIC_DIR}:/etc/traefik/dynamic`
      );
    });

    it("mounts the configured HOST_DATA_DIR path instead of DATA_DIR", () => {
      const parsed = withHostDataDir("/srv/laber-data", () =>
        parse(stringify(buildCoreCompose(minimalConfig).compose))
      );
      const volumes = parsed.services["reverse-proxy"].volumes as string[];
      expect(volumes).toContain(
        "/srv/laber-data/core/dynamic:/etc/traefik/dynamic"
      );
      expect(
        volumes.some((volume) => volume.includes(TEST_DATA_DIR))
      ).toBe(false);
    });

    it("resolves the dynamic config directory from HOST_DATA_DIR", () => {
      expect(
        withHostDataDir("/srv/laber-data", () => getCoreDynamicDir())
      ).toBe(join("/srv/laber-data", "core", "dynamic"));
    });

    it("defaults the dynamic bind source to the homelab host path", () => {
      const parsed = withHostDataDir(undefined, () =>
        parse(stringify(buildCoreCompose(minimalConfig).compose))
      );
      expect(parsed.services["reverse-proxy"].volumes).toContain(
        `${DEFAULT_HOST_DATA_DIR}/core/dynamic:/etc/traefik/dynamic`
      );
      expect(withHostDataDir(undefined, () => getCoreDynamicDir())).toBe(
        join(DEFAULT_HOST_DATA_DIR, "core", "dynamic")
      );
    });

    it("defines acme and traefik named volumes", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.volumes).toBeDefined();
      expect("acme" in parsed.volumes).toBe(true);
      expect("traefik" in parsed.volumes).toBe(true);
    });
  });

  describe("environment", () => {
    it("references CF_DNS_API_TOKEN instead of embedding the secret", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(
        parsed.services["reverse-proxy"].environment.CF_DNS_API_TOKEN
      ).toBe("${CF_DNS_API_TOKEN}");
    });

    it("never embeds secret values in the compose file", () => {
      const result = getCoreComposeContent(minimalConfig);
      expect(result).not.toContain("test-token-123");
    });

    it("omits CLOUDFLARE timeout env vars when config keys are unset", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const env = parsed.services["reverse-proxy"].environment;
      expect(env.CLOUDFLARE_HTTP_TIMEOUT).toBeUndefined();
      expect(env.CLOUDFLARE_POLLING_INTERVAL).toBeUndefined();
      expect(env.CLOUDFLARE_PROPAGATION_TIMEOUT).toBeUndefined();
    });

    it("emits CLOUDFLARE timeout env interpolation when config keys are set", () => {
      const result = getCoreComposeContent({
        ...minimalConfig,
        httpTimeout: "60",
        pollingInterval: "10",
        propagationTimeout: "600",
      });
      const parsed = parse(result);
      const env = parsed.services["reverse-proxy"].environment;
      expect(env.CLOUDFLARE_HTTP_TIMEOUT).toBe("${HTTP_TIMEOUT}");
      expect(env.CLOUDFLARE_POLLING_INTERVAL).toBe("${POLLING_INTERVAL}");
      expect(env.CLOUDFLARE_PROPAGATION_TIMEOUT).toBe(
        "${PROPAGATION_TIMEOUT}"
      );
    });
  });

  describe("injection resistance", () => {
    it("keeps a hostile rootDomain out of labels and YAML structure", () => {
      const hostile = 'example.com"\n  evil: injected';
      const result = getCoreComposeContent({
        ...minimalConfig,
        rootDomain: hostile,
        acmeEmail: "ops@example.com",
      });
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(parsed.evil).toBeUndefined();
      expect(parsed.services["reverse-proxy"].labels).toBeUndefined();
      expect(result).not.toContain(hostile);
    });
  });

  describe("labels", () => {
    it("does not expose an api@internal dashboard router", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].labels).toBeUndefined();
      expect(result).not.toContain("api@internal");
      expect(result).not.toContain("routers.api");
    });
  });

  describe("image pinning", () => {
    it("pins every service image away from mutable latest tags", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const services = parsed.services as Record<
        string,
        { image: string }
      >;
      const images = Object.values(services).map(
        (service) => service.image
      );
      expect(images).toHaveLength(1);
      for (const image of images) {
        expect(image).not.toMatch(/:latest(@|$)/);
      }
      expect(parsed.services["reverse-proxy"].image).toBe(
        "traefik:v3.8.2"
      );
    });
  });

  describe("networks", () => {
    it("attaches reverse-proxy to main network", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].networks).toContain("main");
    });

    it("defines main as external network", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.networks.main.name).toBe("main");
      expect(parsed.networks.main.external).toBe(true);
    });
  });

  describe("command defaults", () => {
    it("does not enable the insecure API or dashboard", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const command = parsed.services["reverse-proxy"].command as string[];
      expect(command.some((c) => c.startsWith("--api.insecure"))).toBe(
        false
      );
      expect(command.some((c) => c.startsWith("--api.dashboard"))).toBe(
        false
      );
    });

    it("defaults log level to INFO", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--log.level=INFO"
      );
    });

    it("sets log format to json", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--log.format=json"
      );
    });

    it("defaults acmeEmail to admin@rootDomain", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const emailCommand = parsed.services["reverse-proxy"].command.find(
        (c: string) =>
          c.startsWith("--certificatesresolvers.letsencrypt.acme.email=")
      );
      expect(emailCommand).toBe(
        "--certificatesresolvers.letsencrypt.acme.email=admin@example.com"
      );
    });

    it("does not emit wildcard TLS domain args", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const command = parsed.services["reverse-proxy"].command as string[];
      expect(
        command.some((c) =>
          c.startsWith("--entrypoints.websecure.http.tls.domains")
        )
      ).toBe(false);
    });

    it("uses the homelab acme storage, resolver and delay", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      const command = parsed.services["reverse-proxy"].command as string[];
      expect(command).toContain(
        "--certificatesresolvers.letsencrypt.acme.storage=/etc/traefik/acme/letsencrypt.json"
      );
      expect(command).toContain(
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.resolvers=8.8.8.8:53"
      );
      expect(command).toContain(
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.delaybeforecheck=300"
      );
    });

    it("enables docker provider", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--providers.docker=true"
      );
    });

    it("disables exposed by default", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--providers.docker.exposedbydefault=false"
      );
    });

    it("sets docker network to main", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--providers.docker.network=main"
      );
    });

    it("watches the dynamic file provider directory", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--providers.file.directory=/etc/traefik/dynamic"
      );
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--providers.file.watch=true"
      );
    });

    it("enables cloudflare DNS challenge", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.provider=cloudflare"
      );
    });

    it("enables insecure skip verify", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--serversTransport.insecureSkipVerify=true"
      );
    });
  });

  describe("custom acmeEmail", () => {
    it("uses provided acmeEmail instead of default", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        acmeEmail: "custom@mysite.org",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      const emailCommand = parsed.services["reverse-proxy"].command.find(
        (c: string) =>
          c.startsWith("--certificatesresolvers.letsencrypt.acme.email=")
      );
      expect(emailCommand).toBe(
        "--certificatesresolvers.letsencrypt.acme.email=custom@mysite.org"
      );
    });
  });

  describe("custom logLevel", () => {
    it("uses provided logLevel", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        logLevel: "DEBUG",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).toContain(
        "--log.level=DEBUG"
      );
    });

    it("does not contain default INFO level when custom is set", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        logLevel: "DEBUG",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"].command).not.toContain(
        "--log.level=INFO"
      );
    });
  });

  describe("full config with all options", () => {
    it("emits only the reverse-proxy service", () => {
      const config: CoreConfig = {
        rootDomain: "mysite.dev",
        cfDnsApiToken: "full-token",
        httpTimeout: "90",
        pollingInterval: "15",
        propagationTimeout: "120",
        logLevel: "WARN",
        acmeEmail: "ops@mysite.dev",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);

      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(Object.keys(parsed.services)).toEqual(["reverse-proxy"]);
    });
  });

  describe("traefik is always present", () => {
    it("is present with minimal config", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
    });

    it("is present with timeout options only", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        httpTimeout: "60",
        pollingInterval: "10",
        propagationTimeout: "600",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(Object.keys(parsed.services)).toEqual(["reverse-proxy"]);
    });

    it("is present with all options", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        extraNetworks: "auth, monitor",
        httpTimeout: "60",
        pollingInterval: "10",
        propagationTimeout: "600",
        acmeEmail: "ops@example.com",
        logLevel: "DEBUG",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(Object.keys(parsed.services)).toEqual(["reverse-proxy"]);
    });
  });

  describe("extra networks", () => {
    const extraConfig: CoreConfig = {
      ...minimalConfig,
      extraNetworks: "auth, monitor",
    };

    it("declares each network external and attaches only the proxy", () => {
      const parsed = parse(
        getCoreComposeContent({
          ...extraConfig,
          httpTimeout: "60",
        })
      );
      expect(parsed.services["reverse-proxy"].networks).toEqual([
        "main",
        "auth",
        "monitor",
      ]);
      expect(Object.keys(parsed.networks)).toEqual([
        "main",
        "auth",
        "monitor",
      ]);
      for (const name of ["main", "auth", "monitor"]) {
        expect(parsed.networks[name]).toEqual({ name, external: true });
      }
      expect(Object.keys(parsed.services)).toEqual(["reverse-proxy"]);
    });

    it("keeps the docker provider pin on the core network", () => {
      const parsed = parse(getCoreComposeContent(extraConfig));
      expect(parsed.services["reverse-proxy"].command).toContain(
        `--providers.docker.network=${CORE_NETWORK}`
      );
    });

    it("generates exactly the default output for an empty list", () => {
      expect(
        getCoreComposeContent({ ...minimalConfig, extraNetworks: "" })
      ).toBe(getCoreComposeContent(minimalConfig));
      expect(
        Object.keys(parse(getCoreComposeContent(minimalConfig)).networks)
      ).toEqual([CORE_NETWORK]);
    });

    it("normalizes duplicates and main out of the list", () => {
      const parsed = parse(
        getCoreComposeContent({
          ...minimalConfig,
          extraNetworks: " auth, auth, main, monitor ",
        })
      );
      expect(parsed.services["reverse-proxy"].networks).toEqual([
        "main",
        "auth",
        "monitor",
      ]);
      expect(Object.keys(parsed.networks)).toEqual([
        "main",
        "auth",
        "monitor",
      ]);
    });
  });

  describe("deployCore env file", () => {
    afterEach(async () => {
      resetDockerStub();
      await db.delete(coreConfig);
    });

    const captureEnv = async (): Promise<string> => {
      let envContent = "";
      dockerStub.runComposeCommand = async (_composePath, command) => {
        const flag = command.indexOf("--env-file");
        if (flag >= 0) {
          envContent = readFileSync(command[flag + 1]!, "utf-8");
        }
        return { output: "core up" };
      };
      await deployCore();
      return envContent;
    };

    it("includes secrets, omitting unset timeouts", async () => {
      await saveCoreConfig({
        ROOT_DOMAIN: "example.com",
        CF_DNS_API_TOKEN: "tok",
      });
      const envContent = await captureEnv();
      expect(envContent).toContain("CF_DNS_API_TOKEN=tok");
      expect(
        envContent
          .trim()
          .split("\n")
          .map((line) => line.split("=")[0])
      ).toEqual(["CF_DNS_API_TOKEN"]);
      expect(envContent).not.toContain("ROOT_DOMAIN=");
      expect(envContent).not.toContain("HTTP_TIMEOUT=");
      expect(envContent).not.toContain("POLLING_INTERVAL=");
      expect(envContent).not.toContain("PROPAGATION_TIMEOUT=");
    });

    it("includes the optional timeout values when set", async () => {
      await saveCoreConfig({
        ROOT_DOMAIN: "example.com",
        CF_DNS_API_TOKEN: "tok",
        HTTP_TIMEOUT: "60",
        POLLING_INTERVAL: "10",
        PROPAGATION_TIMEOUT: "600",
      });
      const envContent = await captureEnv();
      expect(envContent).not.toContain("ROOT_DOMAIN=");
      expect(envContent).toContain("HTTP_TIMEOUT=60");
      expect(envContent).toContain("POLLING_INTERVAL=10");
      expect(envContent).toContain("PROPAGATION_TIMEOUT=600");
    });

    it("normalizes a stored ROOT_DOMAIN when loading core config", async () => {
      await db.insert(coreConfig).values([
        { key: "ROOT_DOMAIN", value: " Example.COM. ", isSecret: false },
        { key: "CF_DNS_API_TOKEN", value: "tok", isSecret: true },
      ]);
      const envContent = await captureEnv();
      const live = readFileSync(
        join(TEST_DATA_DIR, "core", "docker-compose.yaml"),
        "utf-8"
      );
      expect(envContent).toContain("CF_DNS_API_TOKEN=tok");
      expect(live).toContain("admin@example.com");
    });
  });
});
