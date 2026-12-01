FROM node:24.15.0-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.15.0-bookworm-slim
ARG RELEASE=development
LABEL org.opencontainers.image.version=$RELEASE
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY config/ ./config/
COPY prompts/ ./prompts/
COPY src/ ./src/
COPY db/mysql/ ./db/mysql/
COPY scripts/build-catalog.ts scripts/serve.ts scripts/serve-mcp.ts ./scripts/
RUN mkdir catalog .pi-local && chown node:node catalog .pi-local
USER node
CMD ["node", "scripts/serve.ts"]
