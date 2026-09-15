# syntax=docker/dockerfile:1.7
# Builds any backend app in the workspace:  --build-arg APP=api-gateway
ARG NODE_IMAGE=node:26-alpine

FROM ${NODE_IMAGE} AS build
RUN npm install -g pnpm@12.26.0
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY package.json tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps apps
ARG APP
# Each build explicitly installs its filtered workspace before running tsc.
ENV PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false
RUN --mount=type=cache,id=tracepulse-pnpm-v12,target=/root/.local/share/pnpm/store,sharing=locked \
    test -n "$APP" && pnpm install --frozen-lockfile --package-import-method=copy --filter "@tracepulse/${APP}..."
RUN pnpm exec tsc -b "apps/${APP}"
RUN --mount=type=cache,id=tracepulse-pnpm-v12,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm --filter "@tracepulse/${APP}" deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
ARG APP
ENV NODE_ENV=production
WORKDIR /app
# /data belongs to the runtime user so named volumes mounted there are writable.
RUN apk add --no-cache tini wget \
    && mkdir -p /data && chown node:node /data
COPY --from=build --chown=node:node /out ./
USER node
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]
