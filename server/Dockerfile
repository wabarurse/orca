FROM oven/bun:1.4.2-alpine
WORKDIR /app
COPY server/package.json package.json
RUN bun install --production
COPY src/core/sync/items.ts src/core/sync/items.ts
COPY server server
USER bun
EXPOSE 8787
CMD ["bun", "server/main.ts"]
