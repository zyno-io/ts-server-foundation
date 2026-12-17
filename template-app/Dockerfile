FROM node:26-alpine AS tooling

WORKDIR /app
ENV YARN_ENABLE_GLOBAL_CACHE=false
ENV YARN_ENABLE_MIRROR=false

COPY package.json yarn.lock .yarnrc.yml ./

FROM tooling AS build

RUN --mount=type=secret,id=PRIVATE_NPM_TOKEN \
    PRIVATE_NPM_TOKEN="$(cat /run/secrets/PRIVATE_NPM_TOKEN 2>/dev/null || true)" \
    npx --yes --@zyno-io:registry=https://registry.npmjs.org/ @zyno-io/yarn-helper@1.1.0 \
      --retry-network install --immutable

COPY tsconfig.json ./
COPY src/ ./src/
RUN yarn build

FROM tooling AS production-dependencies

# The build stage already ran the compiler's postinstall hook.
RUN --mount=type=secret,id=PRIVATE_NPM_TOKEN \
    npm pkg delete scripts.postinstall && \
    PRIVATE_NPM_TOKEN="$(cat /run/secrets/PRIVATE_NPM_TOKEN 2>/dev/null || true)" \
    npx --yes --@zyno-io:registry=https://registry.npmjs.org/ @zyno-io/yarn-helper@1.1.0 \
      --retry-network workspaces focus --production

RUN npx --yes --@zyno-io:registry=https://registry.npmjs.org/ @zyno-io/yarn-helper@1.1.0 prune-pnp-cache && \
    mkdir -p .yarn/unplugged

FROM node:26-alpine

WORKDIR /app
RUN apk add --no-cache tini

COPY --from=production-dependencies /app/.pnp.cjs /app/.pnp.loader.mjs ./
COPY --from=production-dependencies /app/.yarn/cache ./.yarn/cache
COPY --from=production-dependencies /app/.yarn/unplugged ./.yarn/unplugged
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist

ENV NODE_ENV=production
ENV NODE_OPTIONS="--require=/app/.pnp.cjs --experimental-loader=/app/.pnp.loader.mjs"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", ".", "server:start"]
