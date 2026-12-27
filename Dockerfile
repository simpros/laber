# syntax=docker/dockerfile:1

ARG BUN_VERSION

FROM oven/bun:${BUN_VERSION} AS base

WORKDIR /app

FROM base AS pruner

RUN bun add -g turbo@^2

COPY . .
RUN turbo prune @laber/server @laber/web --docker

FROM base AS builder

COPY --from=pruner /app/out/json/ .
RUN --mount=type=secret,id=kit_npm_token,env=KIT_NPM_TOKEN \
    bun install --frozen-lockfile

COPY --from=pruner /app/out/full/ .
RUN bun run build --filter=@laber/web \
    && bun run --filter=@laber/server compile

FROM base AS prod-deps

COPY --from=pruner /app/out/json/ .
RUN --mount=type=secret,id=kit_npm_token,env=KIT_NPM_TOKEN \
    bun install --production --frozen-lockfile

# Digest must match the BUN_VERSION tag; verify:toolchain enforces it.
FROM oven/bun:${BUN_VERSION}-distroless@sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2 AS runtime

FROM base AS state

COPY --from=runtime /etc/passwd /tmp/passwd
COPY --from=runtime /etc/group /tmp/group

# Pre-create the nested mount point: Docker would create /data/core as root in a
# fresh volume, and the server could not write its compose file there.
RUN mkdir -p /data/core/dynamic /rootfs/etc \
    && chown -R 1001:1001 /data \
    && printf 'app:x:1001:1001:app:/data:/usr/sbin/nologin\n' >> /tmp/passwd \
    && printf 'app:x:1001:\n' >> /tmp/group \
    && cp /tmp/passwd /rootfs/etc/passwd \
    && cp /tmp/group /rootfs/etc/group

FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747 AS tools

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      openssh-client \
    && rm -rf /var/lib/apt/lists/*

# Stage git/ssh, their helpers/config, and non-base shared libraries for the
# distroless runtime (which already ships glibc and ca-certificates).
RUN set -eu; \
    mkdir -p \
      /rootfs/usr/bin \
      /rootfs/usr/lib/git-core \
      /rootfs/usr/lib/openssh \
      /rootfs/etc/ssh \
      /rootfs/usr/share/git-core; \
    cp -a /usr/bin/git /usr/bin/git-shell /rootfs/usr/bin/; \
    cp -a /usr/lib/git-core/. /rootfs/usr/lib/git-core/; \
    cp -a /usr/share/git-core/templates /rootfs/usr/share/git-core/; \
    cp -a /usr/lib/openssh/. /rootfs/usr/lib/openssh/; \
    cp -a /etc/ssh/. /rootfs/etc/ssh/; \
    for bin in scp sftp ssh ssh-add ssh-agent ssh-keygen ssh-keyscan; do \
      if [ -e "/usr/bin/$bin" ]; then \
        cp -a "/usr/bin/$bin" /rootfs/usr/bin/; \
      fi; \
    done; \
    find /rootfs -type f -perm /111 | while IFS= read -r file; do \
      ldd "$file" 2>/dev/null || true; \
    done | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' | sort -u | \
    while IFS= read -r lib; do \
      case "$(basename "$lib")" in \
        libc.so.6|libm.so.6|libmvec.so.1|libdl.so.2|libpthread.so.0|librt.so.1|libresolv.so.2|libnss_*.so.2|libanl.so.1|libnsl.so.1|libutil.so.1|libthread_db.so.1|libBrokenLocale.so.1|libc_malloc_debug.so.0|libpcprofile.so|libmemusage.so|ld-linux-*.so.*) \
          continue \
          ;; \
      esac; \
      case "$lib" in \
        /lib/*) target="/rootfs/usr/lib/${lib#/lib/}" ;; \
        *) target="/rootfs$lib" ;; \
      esac; \
      mkdir -p "$(dirname "$target")"; \
      cp -aL "$lib" "$target"; \
    done

FROM docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker-cli

FROM runtime AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3001
ENV WEB_ROOT=/app/apps/web/build
ENV DATABASE_PATH=/data/laber.db
ENV DATA_DIR=/data

COPY --from=builder --chown=1001:1001 /app/apps/server ./apps/server
COPY --from=builder --chown=1001:1001 /app/apps/server/dist/laber-server ./apps/server/dist/laber-server
COPY --from=builder --chown=1001:1001 /app/packages/db/drizzle ./apps/server/drizzle
COPY --from=builder --chown=1001:1001 /app/packages ./packages
COPY --from=builder --chown=1001:1001 /app/apps/web/build ./apps/web/build
COPY --from=builder --chown=1001:1001 /app/apps/web/package.json ./apps/web/package.json
COPY --from=prod-deps --chown=1001:1001 /app/node_modules ./node_modules
COPY --from=prod-deps --chown=1001:1001 /app/package.json ./package.json
COPY --from=prod-deps --chown=1001:1001 /app/bunfig.toml ./bunfig.toml

COPY --from=tools /rootfs/ /
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=state /rootfs/etc/passwd /etc/passwd
COPY --from=state /rootfs/etc/group /etc/group
COPY --from=state --chown=1001:1001 /data /data

USER 1001:1001

WORKDIR /app/apps/server

VOLUME /data

EXPOSE 3001/tcp

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/usr/local/bin/bun", "-e", "const r = await fetch('http://127.0.0.1:3001/health').catch(() => null); process.exit(r?.ok ? 0 : 1)"]

ENTRYPOINT []
CMD ["/app/apps/server/dist/laber-server"]
