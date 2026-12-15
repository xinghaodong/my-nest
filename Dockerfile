# syntax=docker/dockerfile:1
# Build stage: install all deps and compile TypeScript.
FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps --no-audit
COPY . .
# Do NOT prune dev deps: runtime code imports packages that only exist
# as dev transitive deps (e.g. node-abort-controller via fork-ts-checker).
RUN npm run build

# Runtime stage: compiled code + full node_modules (see prune note above).
# Secrets are NOT baked in; they come from the server-side .env via compose.
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
RUN mkdir -p uploads/models uploads/odm_cache \
 && chown -R node:node /app
USER node
EXPOSE 3001
# Direct node entry: start:prod uses cross-env, which is a devDependency.
CMD ["node", "dist/main.js"]
