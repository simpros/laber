import "../setup";
import { statSync } from "fs";
import { dirname } from "path";
import { describe, expect, it } from "bun:test";
import {
  getManagedSecretPath,
  writeManagedSecretFile,
} from "../../src/libs/stack-secret-files";

describe("writeManagedSecretFile", () => {
  it("leaves the file readable by non-root container users inside 0700 dirs", () => {
    const target = writeManagedSecretFile(
      getManagedSecretPath("secret-mode-stack", "grafana_admin_password"),
      "s3cr3t"
    );

    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(statSync(dirname(target)).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(dirname(target))).mode & 0o777).toBe(0o700);
  });

  it("restores group/other read when rewriting an existing secret", () => {
    const path = getManagedSecretPath("secret-mode-stack", "influx_token");
    writeManagedSecretFile(path, "first");
    const target = writeManagedSecretFile(path, "second");

    expect(statSync(target).mode & 0o044).toBe(0o044);
  });
});
