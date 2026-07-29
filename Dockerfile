# Debian-based image: argon2's prebuilt native binaries target glibc.
FROM node:22-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build --chown=node:node /app/dist ./dist
# Migration SQL + journal must ship in the image: they are applied on startup.
COPY --chown=node:node drizzle ./drizzle

# The default UPLOADS_DIR is ./uploads, and the app creates it at startup — but
# /app belongs to root while the process runs as `node`, so it has to exist and
# be owned before the drop. Without this the container crash-loops on EACCES.
# Mount a volume here in production; the image's copy is empty and ephemeral.
RUN mkdir -p /app/uploads/receipts && chown -R node:node /app/uploads
VOLUME ["/app/uploads"]

USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
