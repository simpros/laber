import "./setup";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createApp } from "../src/app";
import { req } from "./helpers";

const INDEX_HTML =
  '<!doctype html><html><body><div id="root"></div><script src="/assets/app.js"></script></body></html>';
const BIG_JS = `console.log("${"laber-".repeat(200)}");\n`;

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
    writeFileSync(join(root, "assets", "big.js"), BIG_JS);
    app = createApp({ webRoot: root });
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves assets with their content type and immutable caching", async () => {
    const js = await app.handle(req("/assets/app.js"));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(js.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable"
    );
    expect(js.headers.get("etag")).toBeTruthy();
    expect(js.headers.get("last-modified")).toBeTruthy();
    expect(js.headers.get("content-encoding")).toBeNull();
    expect(await js.text()).toBe("console.log('laber');\n");

    const css = await app.handle(req("/assets/app.css"));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
  });

  it("revalidates the SPA shell and supports conditional requests", async () => {
    const index = await app.handle(req("/"));
    expect(index.status).toBe(200);
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(index.headers.get("etag")).toBeTruthy();
    expect(index.headers.get("last-modified")).toBeTruthy();

    const asset = await app.handle(req("/assets/app.js"));
    const etag = asset.headers.get("etag")!;
    const byEtag = await app.handle(
      req("/assets/app.js", { headers: { "if-none-match": etag } })
    );
    expect(byEtag.status).toBe(304);
    expect(byEtag.headers.get("etag")).toBe(etag);
    expect(await byEtag.text()).toBe("");

    const byDate = await app.handle(
      req("/assets/app.js", {
        headers: {
          "if-modified-since": asset.headers.get("last-modified")!,
        },
      })
    );
    expect(byDate.status).toBe(304);
  });

  it("compresses large text assets when the client accepts gzip", async () => {
    const compressed = await app.handle(
      req("/assets/big.js", { headers: { "accept-encoding": "gzip" } })
    );
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
    const body = new Uint8Array(await compressed.arrayBuffer());
    expect(gunzipSync(body).toString()).toBe(BIG_JS);
  });

  it("returns 404 for missing hashed assets instead of index.html", async () => {
    const missing = await app.handle(req("/assets/missing.js"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await missing.json()).toMatchObject({
      type: "not-found",
      code: "not-found",
      status: 404,
      title: "Not Found",
    });

    const deep = await app.handle(req("/stacks/demo"));
    expect(deep.status).toBe(200);
    expect(await deep.text()).toBe(INDEX_HTML);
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
    expect(unknown.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await unknown.json()).toMatchObject({
      type: "not-found",
      code: "not-found",
      status: 404,
    });
  });

  it("does not serve the SPA for non-GET methods", async () => {
    const post = await app.handle(req("/stacks", { method: "POST" }));
    expect(post.status).toBe(404);
    expect(post.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await post.json()).toMatchObject({
      code: "not-found",
      status: 404,
    });
  });

  it("behaves as an API-only app when the web root is missing", async () => {
    const missing = createApp({ webRoot: join(dir, "absent") });
    const rootRes = await missing.handle(req("/"));
    expect(rootRes.status).toBe(404);
    expect(rootRes.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await rootRes.json()).toMatchObject({
      code: "not-found",
      status: 404,
    });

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
