import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { validationMessage } from "../../libs/validation";
import {
  REMOTE_ROOT_PATTERN,
  SSH_HOST_PATTERN,
  SSH_USER_PATTERN,
} from "../../libs/ssh-host";

const sshHost = t.String({
  maxLength: 253,
  pattern: SSH_HOST_PATTERN,
  error: validationMessage("SSH host must be a DNS name or IPv4 address"),
});
const sshUser = t.String({
  pattern: SSH_USER_PATTERN,
  error: validationMessage(
    "SSH user may only contain letters, digits, dots, underscores and dashes, and cannot start with a dash"
  ),
});
// Use a Number constraint so JSON-body integers are not coerced from numeric
// strings by Elysia's `t.Integer` body coercion.
const sshPortSchema = {
  minimum: 1,
  maximum: 65535,
  multipleOf: 1,
  error: validationMessage("SSH port must be between 1 and 65535"),
};
const sshPort = t.Number(sshPortSchema);
const remoteRoot = t.String({
  pattern: REMOTE_ROOT_PATTERN,
  error: validationMessage(
    'Remote root must be a normalized absolute path without "..", "$", a backslash or a trailing slash, and cannot be "/"'
  ),
});
const hostName = t.String({
  minLength: 1,
  pattern: "\\S",
  error: validationMessage("Host name is required"),
});

export const Post = {
  Body: t.Object(
    {
      name: hostName,
      sshHost,
      sshPort: t.Optional(
        t.Number({
          ...sshPortSchema,
          default: 22,
        })
      ),
      sshUser,
      sshPrivateKey: t.Optional(t.Nullable(t.String({ default: null }))),
      remoteRoot: t.Optional(
        t.String({
          pattern: REMOTE_ROOT_PATTERN,
          default: "/opt/laber",
          error: validationMessage(
            'Remote root must be a normalized absolute path without "..", "$", a backslash or a trailing slash, and cannot be "/"'
          ),
        })
      ),
    },
    { additionalProperties: true }
  ),
};
export type Post = {
  Body: UnwrapSchema<typeof Post.Body>;
};

export const ByIdPut = {
  Body: t.Object(
    {
      name: t.Optional(hostName),
      sshHost: t.Optional(sshHost),
      sshPort: t.Optional(sshPort),
      sshUser: t.Optional(sshUser),
      sshPrivateKey: t.Optional(t.Nullable(t.String())),
      remoteRoot: t.Optional(remoteRoot),
    },
    { additionalProperties: true }
  ),
};
export type ByIdPut = {
  Body: UnwrapSchema<typeof ByIdPut.Body>;
};

export const ById = {
  Params: t.Object(
    { id: t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }) },
    { additionalProperties: true }
  ),
};
