# syntax=docker/dockerfile:1.7
# Builds any backend app in the workspace:  --build-arg APP=api-gateway
ARG NODE_IMAGE=node:26-alpine

FROM ${NODE_IMAGE} AS build
ARG APP
RUN npm install -g pnpm@12.26.0 && test -n "$APP"
WORKDIR /repo
# Fetch dependencies from the lockfile alone so this layer survives source edits.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm fetch
COPY package.json tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps apps
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --offline --filter "@tracepulse/${APP}..."
RUN pnpm exec tsc -b "apps/${APP}"
RUN pnpm --filter "@tracepulse/${APP}" deploy --prod --legacy /out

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
