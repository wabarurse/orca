FROM oven/bun:1.4.2-alpine
WORKDIR /app
COPY server/package.json package.json
RUN bun install --production
COPY src/core/sync/items.ts src/core/sync/items.ts
COPY src/config/result.ts src/config/result.ts
COPY server/main.ts server/db.ts server/blobs.ts server/limits.ts server/oauth.ts server/public.ts server/origins.ts server/mcp.ts server/tools.ts server/store.ts server/health.ts server/
COPY server/migrations server/migrations
USER bun
EXPOSE 8787 8788
CMD ["bun", "server/main.ts"]
