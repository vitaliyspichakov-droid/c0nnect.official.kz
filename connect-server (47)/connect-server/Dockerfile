# Сервер C0nnect для хостинга с Docker (Render, Railway, Fly.io, VPS с Docker)
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Данные храним в отдельной папке, которую нужно подключить как постоянный диск
ENV DATA_FILE=/data/data.json MAINT_FILE=/data/maint.json TRUST_PROXY=1
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "server.js"]
