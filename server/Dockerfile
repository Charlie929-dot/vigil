FROM node:22-alpine
WORKDIR /app
COPY server/ ./server/
ENV VIGIL_HOST=0.0.0.0
ENV VIGIL_PORT=47820
ENV VIGIL_DATA_DIR=/data
ENV VIGIL_AGENT_MODE=relay
VOLUME ["/data"]
EXPOSE 47820
CMD ["node", "server/index.mjs"]
