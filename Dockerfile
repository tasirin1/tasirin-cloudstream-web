FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
RUN apk add --no-cache curl ca-certificates \
 && curl -fsSL -o /usr/local/bin/wgcf https://github.com/ViRb3/wgcf/releases/download/v2.2.31/wgcf_2.2.31_linux_amd64 \
 && curl -fsSL -o /tmp/wireproxy.tar.gz https://github.com/windtf/wireproxy/releases/download/v1.1.2/wireproxy_linux_amd64.tar.gz \
 && tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy \
 && chmod +x /usr/local/bin/wgcf /usr/local/bin/wireproxy && rm /tmp/wireproxy.tar.gz
COPY server.js moviebox.js start.sh ./
COPY public ./public
USER node
EXPOSE 8080
ENV WARP_PROXY=http://127.0.0.1:25345
CMD ["sh", "start.sh"]
