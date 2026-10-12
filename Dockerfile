# CPMS server image: builds the dashboard, then runs the backend, which serves it.

FROM node:22-alpine AS dashboard
WORKDIR /src
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY backend/ ./
COPY --from=dashboard /src/dist /app/frontend/dist
# Secrets that are files (the signing key) live in a volume, owned by the unprivileged user
RUN mkdir -p /data && chown node:node /data
USER node
ENV CPMS_DATA_DIR=/data FRONTEND_DIR=/app/frontend/dist PORT=3001
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1
CMD ["node", "server.js"]
