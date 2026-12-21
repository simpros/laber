import "../setup";
import { afterEach, describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { db, coreConfig } from "@laber/db";
import { buildCoreCompose } from "../../src/lib/core-compose";
import {
  CORE_NETWORK,
  DEFAULT_HOST_DATA_DIR,
  getCoreDynamicDir,
} from "../../src/lib/core-identity";
import {
  deployCore,
  saveCoreConfig,
  type CoreConfig,
} from "../../src/lib/core-stack";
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

    it("does not include tunnel service", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel).toBeUndefined();
    });

    it("does not include cloudflare-companion service", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"]).toBeUndefined();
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
      const result = getCoreComposeContent({
        ...minimalConfig,
        tunnelToken: "super-secret-tunnel",
        zoneId: "super-secret-zone",
      });
      expect(result).not.toContain("test-token-123");
      expect(result).not.toContain("super-secret-tunnel");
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
        zoneId: "zone-abc-123",
      });
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(parsed.evil).toBeUndefined();
      expect(parsed.services["reverse-proxy"].labels).toBeUndefined();
      expect(
        parsed.services["cloudflare-companion"].environment.TARGET_DOMAIN
      ).toBe(hostile);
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
      const result = getCoreComposeContent({
        ...minimalConfig,
        tunnelToken: "tunnel-token",
        zoneId: "zone-abc-123",
      });
      const parsed = parse(result);
      const services = parsed.services as Record<
        string,
        { image: string }
      >;
      const images = Object.values(services).map(
        (service) => service.image
      );
      expect(images).toHaveLength(3);
      for (const image of images) {
        expect(image).not.toMatch(/:latest(@|$)/);
      }
      expect(parsed.services.tunnel.image).toMatch(
        /^cloudflare\/cloudflared:[^:]+@sha256:[0-9a-f]{64}$/
      );
      expect(parsed.services["cloudflare-companion"].image).toMatch(
        /^ghcr\.io\/tiredofit\/docker-traefik-cloudflare-companion:[^:]+@sha256:[0-9a-f]{64}$/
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

  describe("config with tunnel token", () => {
    const tunnelConfig: CoreConfig = {
      ...minimalConfig,
      tunnelToken: "my-tunnel-token",
    };

    it("adds tunnel service", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel).toBeDefined();
    });

    it("uses a pinned cloudflare/cloudflared image", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.image).toBe(
        "cloudflare/cloudflared:2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4"
      );
    });

    it("sets no-new-privileges security opt", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.security_opt).toEqual([
        "no-new-privileges:true",
      ]);
    });

    it("sets tunnel container name", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.container_name).toBe("laber-tunnel");
    });

    it("sets tunnel command to 'tunnel run'", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.command).toBe("tunnel run");
    });

    it("references TUNNEL_TOKEN instead of embedding the secret", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.environment.TUNNEL_TOKEN).toBe(
        "${TUNNEL_TOKEN}"
      );
    });

    it("connects tunnel to main network", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.networks).toContain("main");
    });

    it("sets restart policy to unless-stopped", () => {
      const result = getCoreComposeContent(tunnelConfig);
      const parsed = parse(result);
      expect(parsed.services.tunnel.restart).toBe("unless-stopped");
    });
  });

  describe("config with zone ID", () => {
    const zoneConfig: CoreConfig = {
      ...minimalConfig,
      zoneId: "zone-abc-123",
    };

    it("adds cloudflare-companion service", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"]).toBeDefined();
    });

    it("uses pinned companion image", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].image).toBe(
        "ghcr.io/tiredofit/docker-traefik-cloudflare-companion:7.4.0@sha256:9aa01b6d0914e6578ea492d1fefa9e86cb33e06fcba69e6f9bf695b38e174b3b"
      );
    });

    it("sets no-new-privileges security opt", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].security_opt).toEqual(
        ["no-new-privileges:true"]
      );
    });

    it("sets companion container name", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].container_name).toBe(
        "laber-cloudflare-companion"
      );
    });

    it("references the API token for CF_TOKEN instead of embedding it", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.CF_TOKEN
      ).toBe("${CF_DNS_API_TOKEN}");
    });

    it("sets TARGET_DOMAIN from rootDomain", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.TARGET_DOMAIN
      ).toBe("example.com");
    });

    it("sets DOMAIN1 from rootDomain", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.DOMAIN1
      ).toBe("example.com");
    });

    it("sets DOMAIN1_ZONE_ID from zoneId", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.DOMAIN1_ZONE_ID
      ).toBe("zone-abc-123");
    });

    it("sets DOMAIN1_PROXIED to true", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.DOMAIN1_PROXIED
      ).toBe("true");
    });

    it("references the API token in the companion instead of embedding it", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment
          .CF_DNS_API_TOKEN
      ).toBe("${CF_DNS_API_TOKEN}");
    });

    it("defaults HTTP_TIMEOUT to 180", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.HTTP_TIMEOUT
      ).toBe("180");
    });

    it("defaults POLLING_INTERVAL to 30", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment
          .POLLING_INTERVAL
      ).toBe("30");
    });

    it("defaults PROPAGATION_TIMEOUT to 300", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment
          .PROPAGATION_TIMEOUT
      ).toBe("300");
    });

    it("defaults DNS_TTL to 1", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.DNS_TTL
      ).toBe("1");
    });

    it("mounts docker socket as read-only", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].volumes).toContain(
        "/var/run/docker.sock:/var/run/docker.sock:ro"
      );
    });

    it("connects companion to main network", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].networks).toContain(
        "main"
      );
    });

    it("sets restart policy to unless-stopped", () => {
      const result = getCoreComposeContent(zoneConfig);
      const parsed = parse(result);
      expect(parsed.services["cloudflare-companion"].restart).toBe(
        "unless-stopped"
      );
    });
  });

  describe("custom httpTimeout and pollingInterval with zone ID", () => {
    it("uses provided httpTimeout", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        zoneId: "zone-123",
        httpTimeout: "60",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.HTTP_TIMEOUT
      ).toBe("60");
    });

    it("uses provided pollingInterval", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        zoneId: "zone-123",
        pollingInterval: "10",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment
          .POLLING_INTERVAL
      ).toBe("10");
    });

    it("uses provided propagationTimeout", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        zoneId: "zone-123",
        propagationTimeout: "600",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment
          .PROPAGATION_TIMEOUT
      ).toBe("600");
    });

    it("uses provided ttl", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        zoneId: "zone-123",
        ttl: "120",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(
        parsed.services["cloudflare-companion"].environment.DNS_TTL
      ).toBe("120");
    });
  });

  describe("full config with all options", () => {
    it("includes all three services", () => {
      const config: CoreConfig = {
        rootDomain: "mysite.dev",
        cfDnsApiToken: "full-token",
        zoneId: "full-zone-id",
        tunnelToken: "full-tunnel-token",
        httpTimeout: "90",
        pollingInterval: "15",
        propagationTimeout: "120",
        ttl: "60",
        logLevel: "WARN",
        acmeEmail: "ops@mysite.dev",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);

      expect(parsed.services["reverse-proxy"]).toBeDefined();
      expect(parsed.services.tunnel).toBeDefined();
      expect(parsed.services["cloudflare-companion"]).toBeDefined();
    });
  });

  describe("traefik is always present", () => {
    it("is present with minimal config", () => {
      const result = getCoreComposeContent(minimalConfig);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
    });

    it("is present with tunnel token only", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        tunnelToken: "tok",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
    });

    it("is present with zone ID only", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        zoneId: "zone",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
    });

    it("is present with all options", () => {
      const config: CoreConfig = {
        ...minimalConfig,
        tunnelToken: "tok",
        zoneId: "zone",
      };
      const result = getCoreComposeContent(config);
      const parsed = parse(result);
      expect(parsed.services["reverse-proxy"]).toBeDefined();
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
          tunnelToken: "tok",
          zoneId: "zone",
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
      expect(parsed.services.tunnel.networks).toEqual([CORE_NETWORK]);
      expect(parsed.services["cloudflare-companion"].networks).toEqual([
        CORE_NETWORK,
      ]);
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
