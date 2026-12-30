FROM node:26.15.1-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --engine-strict
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --engine-strict

# App code and dependencies stay root-owned and read-only for the node user, which owns only the
# data paths it writes. The bot keeps npm for `npm run backup`.
FROM node:26.15.1-trixie-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /host-metrics/proc/pressure /host-metrics/hwmon /host-metrics/cpu \
    && touch /host-metrics/proc/stat /host-metrics/proc/meminfo \
             /host-metrics/proc/loadavg /host-metrics/proc/uptime \
             /host-metrics/proc/pressure/cpu /host-metrics/proc/pressure/memory \
             /host-metrics/proc/pressure/io \
    && mkdir -p /app/data \
    && chown node:node /app/data \
    && chmod 0700 /app/data
RUN mkdir -p /app/public-data && chown node:node /app/public-data && chmod 0750 /app/public-data
# The mount point of the read-only job records; empty unless the host provides them.
RUN mkdir -p /host-jobs
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "dist/healthcheck.js"]
CMD ["node", "dist/index.js"]

# Public image: only the HTTP service and its allowlisted data contract.
FROM node:26.15.1-trixie-slim AS dashboard
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist/dashboard.js /app/dist/dashboard-config.js /app/dist/dashboard-server.js /app/dist/dashboard-assets.js /app/dist/dashboard-data.js /app/dist/job-label.js /app/dist/dashboard-healthcheck.js /app/dist/badge.js /app/dist/format.js ./dist/
COPY web ./web
# The dashboard only reads public-data, but it must stay owned by node: Docker seeds a new, empty
# shared volume from whichever container mounts it first, and the bot writes there.
# No package manager is needed at run time in the public images.
RUN mkdir -p /app/public-data /app/tls \
    && chown node:node /app/public-data && chmod 0750 /app/public-data \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "dist/dashboard-healthcheck.js"]
CMD ["node", "dist/dashboard.js"]

# Static, public fallback for a separate VPS resource. It has no metric/archive volume.
FROM node:26.15.1-trixie-slim AS fallback
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist/fallback.js /app/dist/fallback-server.js /app/dist/fallback-healthcheck.js /app/dist/dashboard-assets.js /app/dist/dashboard-config.js /app/dist/badge.js ./dist/
COPY web ./web
COPY fallback ./fallback
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "dist/fallback-healthcheck.js"]
CMD ["node", "dist/fallback.js"]

# A plain docker build still produces the bot, as before.
FROM runtime AS bot
