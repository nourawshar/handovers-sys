# Production image: builds the SPA, then runs the API serving it.
#
# Two stages so the runtime image never carries the frontend toolchain:
#   web    — vite build of web/ → /app/web/dist
#   server — node + prisma + the API, with dist copied in and WEB_DIST pointing at it
#
# Debian slim, not alpine: Prisma's engines are happier on glibc, and the difference in size
# is a few MB against an image that must not fail at 2am.

FROM node:22-bookworm-slim AS web
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build


FROM node:22-bookworm-slim AS server
WORKDIR /app
ENV NODE_ENV=production

# Full install on purpose: `prisma` is a devDependency, and both `prisma generate` (build) and
# `prisma migrate deploy` (runtime) need it. A production-only install breaks the entrypoint.
COPY server/package.json server/package-lock.json ./
RUN npm ci

COPY server/ ./
RUN npx prisma generate

COPY --from=web /build/web/dist /app/web/dist
ENV WEB_DIST=/app/web/dist

# UPLOAD_DIR is a volume; create it so the first photo write doesn't fail on a fresh container.
RUN mkdir -p /app/uploads

EXPOSE 3000
# Migrations run on every start: they are idempotent, and a container that starts against an
# old schema is worse than one that restarts.
CMD ["sh", "-c", "npx prisma migrate deploy && node src/server.js"]
