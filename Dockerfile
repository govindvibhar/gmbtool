FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY app ./app
COPY components ./components
COPY lib ./lib
COPY proxy.ts next.config.ts postcss.config.mjs tsconfig.json instrumentation.ts instrumentation-client.ts sentry.server.config.ts ./
COPY scripts/crawler-smoke.ts scripts/crawler-js-test.mjs scripts/gmb-competitor-test.mjs ./scripts/

ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_SENTRY_DSN
ARG NEXT_PUBLIC_POSTHOG_KEY
ARG NEXT_PUBLIC_POSTHOG_HOST
ENV NEXT_PUBLIC_SUPABASE_URL=${NEXT_PUBLIC_SUPABASE_URL}
ENV NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=${NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY}
ENV NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
ENV NEXT_PUBLIC_SENTRY_DSN=${NEXT_PUBLIC_SENTRY_DSN}
ENV NEXT_PUBLIC_POSTHOG_KEY=${NEXT_PUBLIC_POSTHOG_KEY}
ENV NEXT_PUBLIC_POSTHOG_HOST=${NEXT_PUBLIC_POSTHOG_HOST}

RUN npm run build

FROM build AS smoke-build
RUN npx tsc --outDir /app/smoke --module commonjs --moduleResolution node --target es2022 --esModuleInterop --skipLibCheck --strict scripts/crawler-smoke.ts

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build /app/node_modules/playwright ./node_modules/playwright
COPY --from=build /app/node_modules/playwright-core ./node_modules/playwright-core

RUN node node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/.next/cache \
    && chown -R node:node /app/.next/cache

USER node
EXPOSE 3000
CMD ["node", "server.js"]

FROM runtime AS smoke
COPY --from=build /app/node_modules ./node_modules
COPY --from=smoke-build /app/smoke ./smoke
COPY --from=build /app/lib ./lib
COPY --from=build /app/scripts/crawler-js-test.mjs /app/scripts/gmb-competitor-test.mjs ./scripts/
CMD ["sh", "-c", "node --test scripts/gmb-competitor-test.mjs && node scripts/crawler-js-test.mjs --browser && node smoke/scripts/crawler-smoke.js"]

FROM runtime AS production
