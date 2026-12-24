# Pin the base image digest (Docker Hub node:22-alpine multi-arch index, verified 2026-12-24).
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
COPY --chown=node:node server/ ./server/
RUN mkdir -p /data && chown -R node:node /app /data
ENV VIGIL_HOST=0.0.0.0
ENV VIGIL_PORT=47820
ENV VIGIL_DATA_DIR=/data
ENV VIGIL_AGENT_MODE=relay
VOLUME ["/data"]
EXPOSE 47820
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.VIGIL_PORT || 47820) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/index.mjs"]
