import { describe, it, expect } from "bun:test";
import { unwrap, ApiError } from "./api";

describe("unwrap", () => {
  it("returns data on success", () => {
    expect(unwrap({ data: { ok: true }, error: null })).toEqual({
      ok: true,
    });
  });

  it("throws ApiError from a problem document", () => {
    try {
      unwrap({
        data: null,
        error: {
          status: 400,
          value: {
            type: "VALIDATION",
            code: "VALIDATION",
            title: "Bad Request",
            status: 400,
            detail: "Invalid request",
            fields: { name: "required" },
          },
        },
      });
      expect(false).toBe(true);
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("Invalid request");
      expect((e as ApiError).status).toBe(400);
      expect((e as ApiError).code).toBe("VALIDATION");
      expect((e as ApiError).extensions).toEqual({
        fields: { name: "required" },
      });
    }
  });

  it("falls back to the problem title", () => {
    try {
      unwrap({
        data: null,
        error: {
          status: 404,
          value: { title: "Not Found", status: 404 },
        },
      });
      expect(false).toBe(true);
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("Not Found");
      expect((e as ApiError).status).toBe(404);
    }
  });

  it("throws ApiError with a fallback message", () => {
    try {
      unwrap({ data: null, error: { status: 500, value: null } });
      expect(false).toBe(true);
    } catch (e) {
      expect(e as ApiError).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe("Request failed");
    }
  });
});
