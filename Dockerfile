# syntax=docker/dockerfile:1

# ---- Залежності: окремий етап, щоб npm і його кеш не потрапили в готовий образ ----
FROM node:24-alpine AS dependencies
WORKDIR /app
# Спочатку лише списки пакетів: поки вони не змінилися, Docker бере цей шар з кешу
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# ---- Інструменти секціонування: код монтується, pg_dump переносить схему ----
FROM node:24-alpine AS tools
WORKDIR /app
RUN apk add --no-cache postgresql17-client
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
USER node

# ---- Готовий образ застосунку ----
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Процес працює від непривілейованого користувача, який вже є в образі
USER node
EXPOSE 4567

# /health повертає 503, якщо база недоступна, і тоді контейнер стає unhealthy
HEALTHCHECK --interval=10s --timeout=5s --retries=3 --start-period=15s \
  CMD wget --quiet --spider http://127.0.0.1:4567/health || exit 1

# node запускається напряму, без npm, щоб отримувати SIGTERM і коректно завершуватися
CMD ["node", "src/server.js"]
