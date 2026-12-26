FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
# Binary WARP multi-arch (amd64/arm64/arm-v7), checksum dipaku dari
# checksums.txt rilis resmi wgcf v2.2.31 + wireproxy v1.1.2.
ARG TARGETARCH
ARG TARGETVARIANT
RUN apk add --no-cache curl ca-certificates \
 && if [ -z "$TARGETARCH" ]; then case "$(uname -m)" in x86_64) TARGETARCH=amd64;; aarch64) TARGETARCH=arm64;; armv7l) TARGETARCH=arm; TARGETVARIANT=v7;; esac; fi \
 && case "${TARGETARCH}/${TARGETVARIANT}" in \
      amd64/) WGCF_ARCH=amd64; WGCF_SHA=69147e1a517c66129edd8ac8cb60484d6c9515178d7b4a2f95e3c925f225572a; \
              WP_ARCH=amd64; WP_SHA=b7dcff8f6e9d3410364e432aff24154eaa8db8206e0c6faac35d6c6ab06dac51 ;; \
      arm64/) WGCF_ARCH=arm64; WGCF_SHA=b9bdbdeaa3f9f4ba741ba55b8bd94c24f7166c27668eb7e8192ccf9746961182; \
              WP_ARCH=arm64; WP_SHA=aa234db9ef0b2774cb04a79f391bd41c2ededd815fc1a1c720cfdc693c70898d ;; \
      arm/v7) WGCF_ARCH=armv7; WGCF_SHA=207a932daba270dce9a604cda69554e08a25626a1f0b2ab4c00fc841a70b5667; \
              WP_ARCH=arm; WP_SHA=6d3c8c803a7fdeef6083d7f98b960e40925ab0139a138c3c991e1ca55cd8535e ;; \
      *) echo "arsitektur tidak didukung: ${TARGETARCH}/${TARGETVARIANT}" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/wgcf "https://github.com/ViRb3/wgcf/releases/download/v2.2.31/wgcf_2.2.31_linux_${WGCF_ARCH}" \
 && echo "${WGCF_SHA}  /usr/local/bin/wgcf" | sha256sum -c - \
 && curl -fsSL -o /tmp/wireproxy.tar.gz "https://github.com/windtf/wireproxy/releases/download/v1.1.2/wireproxy_linux_${WP_ARCH}.tar.gz" \
 && echo "${WP_SHA}  /tmp/wireproxy.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy \
 && chmod +x /usr/local/bin/wgcf /usr/local/bin/wireproxy && rm /tmp/wireproxy.tar.gz
COPY server.js moviebox.js start.sh ./
COPY providers ./providers
COPY public ./public
USER node
EXPOSE 8080
CMD ["sh", "start.sh"]
