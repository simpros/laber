import "./setup";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { req } from "./helpers";

const INDEX_HTML =
  '<!doctype html><html><body><div id="root"></div><script src="/assets/app.js"></script></body></html>';

describe("SPA static serving", () => {
  const dir = mkdtempSync(join(tmpdir(), "laber-spa-test-"));
  const root = join(dir, "web");
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "index.html"), INDEX_HTML);
    writeFileSync(
      join(root, "assets", "app.js"),
      "console.log('laber');\n"
    );
    writeFileSync(
      join(root, "assets", "app.css"),
      "body { color: black; }\n"
    );
    app = createApp({ webRoot: root });
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves assets with their content type", async () => {
    const js = await app.handle(req("/assets/app.js"));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toBe("console.log('laber');\n");

    const css = await app.handle(req("/assets/app.css"));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
  });

  it("falls back to index.html for deep links and HEAD", async () => {
    const deep = await app.handle(req("/stacks/demo/deep/link"));
    expect(deep.status).toBe(200);
    expect(deep.headers.get("content-type")).toContain("text/html");
    expect(await deep.text()).toBe(INDEX_HTML);

    const head = await app.handle(
      req("/stacks/demo/deep/link", { method: "HEAD" })
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");
  });

  it("leaves /api and /health untouched", async () => {
    const health = await app.handle(req("/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const auth = await app.handle(req("/api/auth/session"));
    expect(auth.status).toBe(404);
    expect(await auth.text()).not.toContain('id="root"');

    const unknown = await app.handle(req("/api/does-not-exist"));
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("text/plain");
    expect(await unknown.text()).toBe("NOT_FOUND");
  });

  it("does not serve the SPA for non-GET methods", async () => {
    const post = await app.handle(req("/stacks", { method: "POST" }));
    expect(post.status).toBe(404);
    expect(await post.text()).toBe("NOT_FOUND");
  });

  it("behaves as an API-only app when the web root is missing", async () => {
    const missing = createApp({ webRoot: join(dir, "absent") });
    const rootRes = await missing.handle(req("/"));
    expect(rootRes.status).toBe(404);
    expect(await rootRes.text()).toBe("NOT_FOUND");

    const health = await missing.handle(req("/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
  });

  it("reads WEB_ROOT from the environment", async () => {
    const previous = process.env.WEB_ROOT;
    process.env.WEB_ROOT = root;
    try {
      const fromEnv = createApp();
      const res = await fromEnv.handle(req("/deep/env/link"));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(INDEX_HTML);
    } finally {
      if (previous === undefined) delete process.env.WEB_ROOT;
      else process.env.WEB_ROOT = previous;
    }
  });
});
