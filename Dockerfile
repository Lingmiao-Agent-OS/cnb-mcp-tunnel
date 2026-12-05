# syntax=docker/dockerfile:1
ARG TUNNEL_VERSION=v0.0.22
ARG NODE_VERSION=24-bookworm-slim
FROM ghcr.io/openai/tunnel-client:${TUNNEL_VERSION} AS tunnel
FROM node:${NODE_VERSION}
ARG CNB_CLI_VERSION=1.25.3
LABEL org.opencontainers.image.title="cnb-mcp-tunnel" \
      org.opencontainers.image.description="CNB MCP via OpenAI Secure MCP Tunnel"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=tunnel /usr/bin/tunnel-client /usr/local/bin/tunnel-client
RUN npm install -g --omit=dev "@cnbcool/cnb-cli@${CNB_CLI_VERSION}" \
 && npm cache clean --force \
 && command -v cnb \
 && tunnel-client --version \
 && cnb mcp --help
COPY --chmod=755 scripts/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chmod=755 scripts/cnb-mcp.sh /usr/local/bin/cnb-mcp.sh
ENV HOME=/home/node \
    CNB_API_ENDPOINT=https://api.cnb.cool \
    CNB_HOST=cnb.cool \
    HEALTH_LISTEN_ADDR=127.0.0.1:8080 \
    MCP_COMMAND=/usr/local/bin/cnb-mcp.sh \
    MCP_STDIO_FAILURE_POLICY=exit
WORKDIR /home/node
USER 1000:1000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD curl -fsS http://127.0.0.1:8080/readyz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["run"]
