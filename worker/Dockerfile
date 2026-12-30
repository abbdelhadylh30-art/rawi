FROM node:22-bookworm-slim

# ffmpeg for editing; python3 + pip for the free `edge-tts` narration voices.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates python3 python3-venv \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src
COPY worker ./worker
COPY public ./public

# Chromium + its system dependencies, matching the installed Playwright version.
RUN npx playwright install --with-deps chromium

# Narration voices in their own virtualenv, exposed on PATH as `edge-tts`.
RUN python3 -m venv /opt/tts \
  && /opt/tts/bin/pip install --no-cache-dir edge-tts \
  && ln -s /opt/tts/bin/edge-tts /usr/local/bin/edge-tts

ENV RAWI_DATA_DIR=/data \
    NODE_ENV=production
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The hosted container is small: keep V8's heap modest so an ffmpeg edit has room beside the worker.
CMD ["node", "--max-old-space-size=384", "worker/server.ts"]
