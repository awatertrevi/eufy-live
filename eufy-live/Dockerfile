ARG BUILD_FROM
FROM node:24-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY config.yaml server.mjs config.mjs eufy-live-card.js ./
CMD ["node", "/app/server.mjs"]
