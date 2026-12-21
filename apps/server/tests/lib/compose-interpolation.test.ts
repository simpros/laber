import "../setup";
import { describe, it, expect } from "bun:test";
import { interpolateComposeString } from "../../src/lib/compose-interpolation";
import { ValidationError } from "../../src/lib/errors";

describe("interpolateComposeString", () => {
  it("resolves bare and braced references", () => {
    const env = { ROOT_DOMAIN: "example.com" };
    expect(interpolateComposeString("$ROOT_DOMAIN", env)).toBe(
      "example.com"
    );
    expect(interpolateComposeString("${ROOT_DOMAIN}", env)).toBe(
      "example.com"
    );
    expect(interpolateComposeString("Host(`${ROOT_DOMAIN}`)", env)).toBe(
      "Host(`example.com`)"
    );
  });

  it("applies default, alternate and required operators", () => {
    const env: Record<string, string> = { SET: "value", EMPTY: "" };
    expect(interpolateComposeString("${MISSING:-fallback}", env)).toBe(
      "fallback"
    );
    expect(interpolateComposeString("${EMPTY:-fallback}", env)).toBe(
      "fallback"
    );
    expect(interpolateComposeString("${EMPTY-fallback}", env)).toBe("");
    expect(interpolateComposeString("${MISSING-fallback}", env)).toBe(
      "fallback"
    );
    expect(interpolateComposeString("${SET:+alt}", env)).toBe("alt");
    expect(interpolateComposeString("${EMPTY:+alt}", env)).toBe("");
    expect(interpolateComposeString("${SET+alt}", env)).toBe("alt");
    expect(interpolateComposeString("${MISSING+alt}", env)).toBe("");
    expect(
      interpolateComposeString("${MISSING:-${SET:-inner}}", env)
    ).toBe("value");
    expect(() =>
      interpolateComposeString("${MISSING:?boom}", env)
    ).toThrow(ValidationError);
    expect(() => interpolateComposeString("${MISSING?boom}", env)).toThrow(
      ValidationError
    );
  });

  it("can treat missing required variables as empty for display paths", () => {
    const env: Record<string, string> = { SET: "value", EMPTY: "" };
    const options = { onRequiredMissing: "empty" } as const;
    expect(
      interpolateComposeString("${MISSING:?boom}", env, options)
    ).toBe("");
    expect(interpolateComposeString("${MISSING?boom}", env, options)).toBe(
      ""
    );
    expect(interpolateComposeString("${EMPTY:?boom}", env, options)).toBe(
      ""
    );
    expect(interpolateComposeString("${EMPTY?boom}", env, options)).toBe(
      ""
    );
    expect(interpolateComposeString("${SET:?boom}", env, options)).toBe(
      "value"
    );
    expect(
      interpolateComposeString("app.${MISSING:?boom}", env, options)
    ).toBe("app.");
  });

  it("keeps compose $$ escapes and literal dollars", () => {
    expect(
      interpolateComposeString("echo $$HOME $${SET} $5", {
        SET: "value",
      })
    ).toBe("echo $HOME ${SET} $5");
  });

  it("replaces unset variables with empty strings like compose", () => {
    expect(interpolateComposeString("grafana.${ROOT_DOMAIN}", {})).toBe(
      "grafana."
    );
  });
});
