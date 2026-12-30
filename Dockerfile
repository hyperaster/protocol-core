FROM --platform=$BUILDPLATFORM node:22-alpine AS web-builder

WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai \
    HUB_HOST=0.0.0.0 \
    HUB_PORT=8090 \
    HUB_DATA_DIR=/data

WORKDIR /app

COPY app/ /app/app/
COPY --from=web-builder /web/ /app/web/

RUN mkdir -p /data && chmod -R a+rX /app && chmod 777 /data

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/api/health', timeout=3)" || exit 1

CMD ["python3", "-u", "/app/app/main.py"]
