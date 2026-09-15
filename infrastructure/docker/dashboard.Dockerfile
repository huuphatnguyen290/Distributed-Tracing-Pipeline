# syntax=docker/dockerfile:1.7
# Static dashboard build served by nginx, which also proxies the API so the
# browser talks to a single origin.
ARG NODE_IMAGE=node:26-alpine
ARG NGINX_IMAGE=nginx:1.29-alpine

FROM ${NODE_IMAGE} AS build
RUN npm install -g pnpm@12.26.0
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY package.json tsconfig.base.json ./
# pnpm validates the dashboard's workspace dependencies against the frozen lockfile.
COPY packages packages
COPY apps/dashboard apps/dashboard
ENV PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false
RUN --mount=type=cache,id=tracepulse-pnpm-v12,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --package-import-method=copy --filter "@tracepulse/dashboard..."
RUN pnpm --filter @tracepulse/dashboard build

FROM ${NGINX_IMAGE} AS runtime
COPY infrastructure/docker/dashboard.nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/dashboard/dist /usr/share/nginx/html
ENV API_UPSTREAM=http://observability-api:4000
EXPOSE 8080
