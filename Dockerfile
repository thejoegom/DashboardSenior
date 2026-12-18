# syntax=docker/dockerfile:1
#
# Imagen de producción para Dokploy — dos targets sobre el mismo repo:
#   - web:    Next.js (`npm run start`) + healthcheck `/api/health`
#   - worker: sync persistente (`npm run worker`), sin puerto ni healthcheck
#
# Configuración en Dokploy (Build Type = Dockerfile):
#   - App "web":    Dockerfile Path = Dockerfile, Context = ., Build Stage = web
#                   (o vacío: `web` es el stage final), dominio + Let's Encrypt.
#   - App "worker": Dockerfile Path = Dockerfile, Context = ., Build Stage = worker,
#                   sin dominio.
#   - NEXT_PUBLIC_SUPABASE_URL: declararla en **Build Time Arguments** (se
#     incrusta en el bundle cliente) Y en Environment (runtime). El resto de
#     variables van solo en Environment; NO pasar secretos como build args.
#
# `src/lib/reportes/pdf.ts` lee `src/assets/logo.png` desde `process.cwd()`;
# por eso el stage `web` conserva `src/assets`.

FROM node:20-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS prod-deps
RUN npm prune --omit=dev

FROM base AS builder
ARG NEXT_PUBLIC_SUPABASE_URL
ENV NEXT_PUBLIC_SUPABASE_URL=${NEXT_PUBLIC_SUPABASE_URL}
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM base AS worker
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json /app/tsconfig.json ./
COPY --from=builder /app/src ./src
CMD ["npm", "run", "worker"]

FROM base AS web
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/package.json /app/next.config.mjs ./
COPY --from=builder /app/src/assets ./src/assets
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["npm", "run", "start"]
