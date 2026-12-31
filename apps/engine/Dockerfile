# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    xvfb \
    x11vnc \
    fonts-liberation \
    fonts-noto-color-emoji \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
  && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
     > /etc/apt/sources.list.d/google-chrome.list \
  && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
  && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 utomator \
  && useradd --system --uid 1001 --gid utomator --create-home utomator \
  && mkdir -p /app \
  && chown -R utomator:utomator /app

WORKDIR /app
COPY --chown=utomator:utomator package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=utomator:utomator server.mjs ./server.mjs

ENV NODE_ENV=production
ENV PORT=3200
ENV CHROME_BIN=/usr/bin/google-chrome-stable
ENV ENABLE_VNC=false
ENV VNC_PORT=5900
ENV MAX_CONTEXTS_PER_WORKER=25
ENV WORKER_IDLE_TTL_MS=60000

USER utomator
EXPOSE 3200 5900

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3200/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
