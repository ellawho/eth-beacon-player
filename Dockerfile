FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY backend ./backend
COPY public ./public

RUN mkdir -p /app/data

ENV NODE_ENV=production
EXPOSE 8787

CMD ["node", "backend/server.js"]
