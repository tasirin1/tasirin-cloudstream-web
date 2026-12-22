FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
COPY server.js moviebox.js ./
COPY public ./public
USER node
EXPOSE 8080
CMD ["node", "server.js"]
