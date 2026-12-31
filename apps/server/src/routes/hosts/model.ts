import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { idParams } from "../../libs/schemas";
import {
  isValidRemoteRoot,
  isValidSshPort,
  isValidSshUser,
} from "../../libs/ssh-host";

const sshHost = t.String({ format: "hostname", maxLength: 253 });
const sshUser = t.Refine(
  t.String(),
  isValidSshUser,
  () =>
    "SSH user may only contain letters, digits, dots, underscores and dashes, and cannot start with a dash"
);

function sshPort(defaultPort?: number) {
  return t.Refine(
    t.Number(defaultPort === undefined ? {} : { default: defaultPort }),
    isValidSshPort,
    () => "SSH port must be between 1 and 65535"
  );
}

function remoteRoot(defaultRoot?: string) {
  return t.Refine(
    t.String(defaultRoot === undefined ? {} : { default: defaultRoot }),
    isValidRemoteRoot,
    () =>
      'Remote root must be a normalized absolute path without "..", "$", a backslash or a trailing slash, and cannot be "/"'
  );
}

const hostName = t.Refine(
  t.String(),
  (value) => value.trim() !== "",
  () => "Host name is required"
);

export const Post = {
  Body: t.Object(
    {
      name: hostName,
      sshHost,
      sshPort: t.Optional(sshPort(22)),
      sshUser,
      sshPrivateKey: t.Optional(t.Nullable(t.String({ default: null }))),
      remoteRoot: t.Optional(remoteRoot("/opt/laber")),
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
      sshPort: t.Optional(sshPort()),
      sshUser: t.Optional(sshUser),
      sshPrivateKey: t.Optional(t.Nullable(t.String())),
      remoteRoot: t.Optional(remoteRoot()),
    },
    { additionalProperties: true }
  ),
};
export type ByIdPut = {
  Body: UnwrapSchema<typeof ByIdPut.Body>;
};

export const ById = { Params: idParams };
