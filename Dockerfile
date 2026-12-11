# syntax=docker/dockerfile:1.7
FROM node:24-alpine AS deps
WORKDIR /app
RUN npm i -g pnpm@12.26.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
WORKDIR /app
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build && pnpm build:scripts

# Load generator (docker compose --profile load run --rm load): thousands of phones from inside the
# compose network, plus the docker CLI to stop/start an app instance mid-game via the mounted socket.
FROM node:24-alpine AS loadgen
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY --from=build /app/dist-scripts ./dist-scripts
ENTRYPOINT ["node", "dist-scripts/load.mjs"]

# App image (the default and LAST stage: `docker build .` and compose `migrate`/`app*` use it).
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 MIGRATIONS_DIR=/app/db/migrations
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
COPY --from=build --chown=app:app /app/public ./public
COPY --from=build --chown=app:app /app/dist-scripts ./dist-scripts
COPY --from=build --chown=app:app /app/db ./db
USER app
EXPOSE 3000
CMD ["node", "server.js"]
