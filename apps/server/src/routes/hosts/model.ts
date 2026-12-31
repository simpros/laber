import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import {
  REMOTE_ROOT_PATTERN,
  SSH_HOST_PATTERN,
  SSH_USER_PATTERN,
} from "../../libs/ssh-host";

const sshHost = t.String({
  maxLength: 253,
  pattern: SSH_HOST_PATTERN,
});
const sshUser = t.String({ pattern: SSH_USER_PATTERN });
const sshPort = t.Integer({ minimum: 1, maximum: 65535 });
const remoteRoot = t.String({ pattern: REMOTE_ROOT_PATTERN });
const hostName = t.String({ minLength: 1, pattern: "\\S" });

export const Post = {
  Body: t.Object(
    {
      name: hostName,
      sshHost,
      sshPort: t.Optional(
        t.Integer({ minimum: 1, maximum: 65535, default: 22 })
      ),
      sshUser,
      sshPrivateKey: t.Optional(t.Nullable(t.String({ default: null }))),
      remoteRoot: t.Optional(
        t.String({ pattern: REMOTE_ROOT_PATTERN, default: "/opt/laber" })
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
