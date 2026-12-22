FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY web ./web
COPY config/config.example.json ./config/config.example.json

# The official image ships an unprivileged "node" user (uid 1000).
USER node
EXPOSE 18081

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:18081/healthz || exit 1

CMD ["node", "src/server.js", "--config", "config/config.json"]
