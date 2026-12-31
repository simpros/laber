import * as v from "valibot";
import type { InferOutput } from "valibot";

export const ByNamePinPut = {
  Body: v.object({
    commit: v.nullable(v.string()),
  }),
};
export type ByNamePinPut = {
  Body: InferOutput<typeof ByNamePinPut.Body>;
};

export const ByNameHostPut = {
  Body: v.object({
    hostId: v.nullable(v.string()),
  }),
};
export type ByNameHostPut = {
  Body: InferOutput<typeof ByNameHostPut.Body>;
};

export const ByNameComposePut = {
  Body: v.object({
    content: v.pipe(
      v.string(),
      v.nonEmpty("Compose content must not be empty")
    ),
  }),
};
export type ByNameComposePut = {
  Body: InferOutput<typeof ByNameComposePut.Body>;
};

export const ByNameEnvPut = {
  Body: v.object({
    entries: v.array(
      v.object({
        key: v.string(),
        value: v.nullable(v.string()),
        isSecret: v.boolean(),
      })
    ),
  }),
};
export type ByNameEnvPut = {
  Body: InferOutput<typeof ByNameEnvPut.Body>;
};

export const ByNameSecretsPut = {
  Body: v.object({
    entries: v.array(
      v.object({
        name: v.string(),
        value: v.nullable(v.string()),
      })
    ),
  }),
};
export type ByNameSecretsPut = {
  Body: InferOutput<typeof ByNameSecretsPut.Body>;
};
