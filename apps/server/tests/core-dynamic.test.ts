import "./setup";
import {
  afterAll,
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
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { app } from "../src/app";
import {
  listCoreDynamicFiles,
  MAX_DYNAMIC_FILE_BYTES,
  readCoreDynamicFile,
  removeCoreDynamicFile,
  writeCoreDynamicFile,
} from "../src/routes/core/core-dynamic";
import { InputError } from "../src/libs/errors";
import { jsonReq, ownerSession, req } from "./helpers";

const previousHostDir = process.env.HOST_DATA_DIR;
let cookie = "";
let hostDir = "";
let dir = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

beforeEach(() => {
  hostDir = mkdtempSync(join(tmpdir(), "laber-dynamic-"));
  process.env.HOST_DATA_DIR = hostDir;
  dir = join(hostDir, "core", "dynamic");
});

afterEach(() => {
  rmSync(hostDir, { recursive: true, force: true });
});

afterAll(() => {
  if (previousHostDir === undefined) delete process.env.HOST_DATA_DIR;
  else process.env.HOST_DATA_DIR = previousHostDir;
});

function url(name: string) {
  return `/api/core/dynamic/${encodeURIComponent(name)}`;
}

async function send(method: string, name: string, content?: string) {
  const res = await app.handle(
    content === undefined
      ? req(url(name), { method, headers: { cookie } })
      : jsonReq(url(name), method, { content }, cookie)
  );
  return {
    status: res.status,
    body: (await res.json()) as {
      detail?: string;
      code?: string;
      file?: { name: string; size: number; content?: string };
    },
  };
}

function seed(name: string, content = "http: {}\n") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content);
}

describe("core dynamic files API", () => {
  it("requires a session", async () => {
    for (const request of [
      req("/api/core/dynamic"),
      req(url("a.yml")),
      jsonReq(url("a.yml"), "PUT", { content: "" }),
      req(url("a.yml"), { method: "DELETE" }),
    ]) {
      expect((await app.handle(request)).status).toBe(401);
    }
    expect(existsSync(dir)).toBe(false);
  });

  it("creates the directory and lists an empty set", async () => {
    const res = await app.handle(
      req("/api/core/dynamic", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ files: [] });
    expect(existsSync(dir)).toBe(true);
  });

  it("creates, reads, updates and deletes a file", async () => {
    const created = await send("PUT", "my routes.yml", "http: {}\n");
    expect(created.status).toBe(200);
    expect(created.body.file).toMatchObject({
      name: "my routes.yml",
      size: 9,
    });

    await send("PUT", "my routes.yml", "tcp: {}\n");
    const read = await send("GET", "my routes.yml");
    expect(read.body.file?.content).toBe("tcp: {}\n");

    expect((await send("DELETE", "my routes.yml")).status).toBe(200);
    expect(existsSync(join(dir, "my routes.yml"))).toBe(false);
  });

  it("returns 404 for missing files on read and delete", async () => {
    expect((await send("GET", "nope.yml")).status).toBe(404);
    expect((await send("DELETE", "nope.yml")).status).toBe(404);
  });

  it("rejects invalid YAML and leaves the existing file untouched", async () => {
    seed("a.yml", "http: {}\n");
    const res = await send("PUT", "a.yml", "a: b: c");
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain("Invalid YAML");
    expect(res.body.detail).toContain("line 1");
    expect(readFileSync(join(dir, "a.yml"), "utf-8")).toBe("http: {}\n");
    expect(readdirSync(dir)).toEqual(["a.yml"]);
  });

  it("caps content by byte size", async () => {
    const atLimit = `# ${"x".repeat(MAX_DYNAMIC_FILE_BYTES - 2)}`;
    expect((await send("PUT", "a.yml", atLimit)).status).toBe(200);
    const multibyte = `# ${"ü".repeat(MAX_DYNAMIC_FILE_BYTES / 2)}`;
    const res = await send("PUT", "b.yml", multibyte);
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain("256 KiB");
    expect(existsSync(join(dir, "b.yml"))).toBe(false);
  });

  it("rejects a body without content", async () => {
    const res = await app.handle(jsonReq(url("a.yml"), "PUT", {}, cookie));
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await res.json()).toMatchObject({ code: "validation" });
  });

  it("reports an inaccessible directory with its cause", async () => {
    writeFileSync(join(hostDir, "core"), "");
    const res = await app.handle(
      req("/api/core/dynamic", { headers: { cookie } })
    );
    expect(res.status).toBe(500);
    expect(((await res.json()) as { detail: string }).detail).toContain(
      dir
    );
  });
});

describe("core dynamic name confinement", () => {
  const routed: Array<[string, string]> = [
    ["parent traversal", "../evil.yml"],
    ["nested path", "sub/evil.yml"],
    ["backslash", "sub\\evil.yml"],
    ["absolute path", "/etc/evil.yml"],
    ["double-encoded separator", "sub%2Fevil.yml"],
    ["dot-dot in a flat name", "a..yml"],
    ["NUL", "evil\0.yml"],
    ["dotfile", ".evil.yml"],
    ["wrong extension", "evil.toml"],
    ["no extension", "evil"],
    ["trailing suffix", "evil.yml.bak"],
    ["overlong name", `${"x".repeat(260)}.yml`],
    ["overlong multibyte name", `${"é".repeat(130)}.yml`],
  ];

  for (const [label, name] of routed) {
    it(`rejects ${label} on read, write and delete`, async () => {
      for (const res of [
        await send("GET", name),
        await send("PUT", name, "http: {}\n"),
        await send("DELETE", name),
      ]) {
        expect(res.status).toBe(422);
        expect(res.body.code).toBe("validation");
      }
      expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    });
  }

  it("rejects names URL parsing would swallow at the lib boundary", async () => {
    for (const name of ["", " ", ".", ".."]) {
      for (const attempt of [
        readCoreDynamicFile(name),
        writeCoreDynamicFile(name, ""),
        removeCoreDynamicFile(name),
      ]) {
        expect(await attempt.catch((e: unknown) => e)).toBeInstanceOf(
          InputError
        );
      }
    }
  });

  it("rejects symlinks and directories without touching the target", async () => {
    mkdirSync(join(dir, "folder.yml"), { recursive: true });
    const target = join(hostDir, "target.yml");
    writeFileSync(target, "secret: 1\n");
    symlinkSync(target, join(dir, "link.yml"));
    symlinkSync(join(hostDir, "gone"), join(dir, "dangling.yml"));

    for (const name of ["folder.yml", "link.yml", "dangling.yml"]) {
      expect((await send("GET", name)).status).toBe(400);
      expect((await send("PUT", name, "a: 1")).status).toBe(400);
      expect((await send("DELETE", name)).status).toBe(400);
    }
    expect(readFileSync(target, "utf-8")).toBe("secret: 1\n");
    expect(readdirSync(dir).sort()).toEqual([
      "dangling.yml",
      "folder.yml",
      "link.yml",
    ]);
    expect(await listCoreDynamicFiles()).toEqual([]);
  });
});

describe("core dynamic listing and writes", () => {
  it("lists only regular YAML files in name order", async () => {
    for (const name of [
      "b.yaml",
      "a.yml",
      ".gitkeep",
      ".hidden.yml",
      "notes.txt",
    ]) {
      seed(name);
    }
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    utimesSync(join(dir, "a.yml"), mtime, mtime);
    const files = await listCoreDynamicFiles();
    expect(files.map((f) => f.name)).toEqual(["a.yml", "b.yaml"]);
    expect(files[0]).toEqual({
      name: "a.yml",
      size: 9,
      updatedAt: mtime.toISOString(),
    });
  });

  it("defaults to 0644 and preserves an existing mode under any umask", async () => {
    seed("private.yml");
    chmodSync(join(dir, "private.yml"), 0o660);
    const umask = process.umask(0o077);
    try {
      await writeCoreDynamicFile("new.yml", "a: 1\n");
      await writeCoreDynamicFile("private.yml", "a: 1\n");
    } finally {
      process.umask(umask);
    }
    expect(statSync(join(dir, "new.yml")).mode & 0o7777).toBe(0o644);
    expect(statSync(join(dir, "private.yml")).mode & 0o7777).toBe(0o660);
  });

  it("replaces the file by rename and leaves no temp file", async () => {
    seed("a.yml");
    const before = statSync(join(dir, "a.yml")).ino;
    await writeCoreDynamicFile("a.yml", "a: 1\n");
    expect(statSync(join(dir, "a.yml")).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["a.yml"]);
  });
});
