# 1. Build the web pages
FROM docker.io/library/node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY apps apps
RUN npm run build

# 2. The service: one process for events, cases and web pages
FROM docker.io/library/node:24-alpine
# pdftotext reads the text inside PDFs
RUN apk add --no-cache poppler-utils
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev -w apps/server
COPY apps/server/src apps/server/src
COPY apps/server/library apps/server/library
COPY --from=web /app/apps/web/dist apps/web/dist
USER node
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
WORKDIR /app/apps/server
CMD ["node", "src/main.ts"]
