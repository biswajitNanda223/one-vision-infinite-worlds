# syntax=docker/dockerfile:1
# One Dockerfile for every app:   docker build --build-arg APP=uber -t ovw-uber .
#
# Sources are TypeScript run directly by Node >= 22.18 (type stripping), so there is no
# compile step. The image contains ONLY the chosen app, the libs it needs, and production
# dependencies (--omit=dev drops typescript, oxlint, turbo, ...).
ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-slim AS deps
ARG APP
WORKDIR /repo
COPY package.json package-lock.json .npmrc ./
COPY libs ./libs
COPY apps/${APP} ./apps/${APP}
# --ignore-scripts: the root `prepare` hook (git hooks) does not exist in the image.
RUN npm ci --omit=dev --ignore-scripts --workspace=@ovw/${APP} --include-workspace-root

FROM node:${NODE_VERSION}-slim AS run
ARG APP
ENV NODE_ENV=production PORT=3000
WORKDIR /repo
COPY --from=deps --chown=node:node /repo /repo
USER node
WORKDIR /repo/apps/${APP}
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# exec form so SIGTERM reaches node (graceful shutdown) instead of a shell
CMD ["node", "src/main.ts"]
