# syntax=docker/dockerfile:1.7
# Static dashboard build served by nginx, which also proxies the API so the
# browser talks to a single origin.
ARG NODE_IMAGE=node:26-alpine
ARG NGINX_IMAGE=nginx:1.29-alpine

FROM ${NODE_IMAGE} AS build
RUN npm install -g pnpm@12.26.0
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm fetch
COPY package.json tsconfig.base.json ./
# The dashboard only borrows type definitions from the trace model.
COPY packages/trace-reconstruction/src/model.ts packages/trace-reconstruction/src/model.ts
COPY apps/dashboard apps/dashboard
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --offline --filter "@tracepulse/dashboard..."
RUN pnpm --filter @tracepulse/dashboard build

FROM ${NGINX_IMAGE} AS runtime
COPY infrastructure/docker/dashboard.nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/dashboard/dist /usr/share/nginx/html
ENV API_UPSTREAM=http://observability-api:4000
EXPOSE 8080
