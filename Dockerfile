FROM docker.io/library/node:24-alpine
# pdftotext reads the text inside PDFs
RUN apk add --no-cache poppler-utils
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev
COPY apps/server/src apps/server/src
COPY apps/server/library apps/server/library
USER node
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
WORKDIR /app/apps/server
CMD ["node", "src/main.ts"]
