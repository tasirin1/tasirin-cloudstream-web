FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
RUN apk add --no-cache curl ca-certificates \
 && curl -fsSL -o /usr/local/bin/wgcf https://github.com/ViRb3/wgcf/releases/download/v2.2.31/wgcf_2.2.31_linux_amd64 \
 && echo "69147e1a517c66129edd8ac8cb60484d6c9515178d7b4a2f95e3c925f225572a  /usr/local/bin/wgcf" | sha256sum -c - \
 && curl -fsSL -o /tmp/wireproxy.tar.gz https://github.com/windtf/wireproxy/releases/download/v1.1.2/wireproxy_linux_amd64.tar.gz \
 && echo "b7dcff8f6e9d3410364e432aff24154eaa8db8206e0c6faac35d6c6ab06dac51  /tmp/wireproxy.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy \
 && chmod +x /usr/local/bin/wgcf /usr/local/bin/wireproxy && rm /tmp/wireproxy.tar.gz
COPY server.js moviebox.js start.sh ./
COPY providers ./providers
COPY public ./public
USER node
EXPOSE 8080
CMD ["sh", "start.sh"]
