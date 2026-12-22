import "./setup";
import { describe, expect, it } from "bun:test";
import { createApp } from "../src/app";
import { listen } from "../src/listen";

describe("HTTP server listen", () => {
  it("keeps a response that stays quiet past Bun's 10s default open", async () => {
    const app = createApp().get("/__idle-timeout", async () => {
      await Bun.sleep(12_500);
      return { ok: true };
    });

    listen(app, 0);
    try {
      const port = app.server?.port;
      if (!port) throw new Error("server did not bind a port");
      const res = await fetch(`http://localhost:${port}/__idle-timeout`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await app.stop(true);
    }
  }, 20_000);
});
