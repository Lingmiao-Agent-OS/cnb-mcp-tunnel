# syntax=docker/dockerfile:1
ARG TUNNEL_VERSION=v0.0.22
ARG NODE_VERSION=24-bookworm-slim
FROM ghcr.io/openai/tunnel-client:${TUNNEL_VERSION} AS tunnel
FROM node:${NODE_VERSION} AS runtime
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
COPY scripts/cnb-mcp-main.mjs scripts/cnb-mcp-proxy.mjs scripts/native-git.mjs scripts/request-gate.mjs scripts/http-session-store.mjs scripts/http-mcp.mjs /usr/local/bin/
COPY scripts/admin-auth.mjs scripts/chatgpt-oauth.mjs scripts/public-mcp-url.mjs scripts/resource-limits.mjs scripts/gateway.mjs scripts/gateway-main.mjs scripts/gateway-admin.html scripts/gateway-admin.js /usr/local/bin/
RUN install -d -m 0700 -o node -g node /git-workspaces /gateway-data
ENV CNB_GIT_WORKSPACE_ROOT=/git-workspaces \
    CNB_GIT_WORKSPACE_QUOTA_MIB=2048 \
    CNB_GIT_IDLE_TTL_SECONDS=86400 \
    HOME=/home/node \
    CNB_API_ENDPOINT=https://api.cnb.cool \
    CNB_HOST=cnb.cool \
    HEALTH_LISTEN_ADDR=127.0.0.1:8080 \
    MCP_COMMAND=/usr/local/bin/cnb-mcp.sh \
    MCP_STDIO_FAILURE_POLICY=exit
WORKDIR /home/node
USER 1000:1000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD curl -fsS http://127.0.0.1:8080/readyz || curl -fsS "http://127.0.0.1:${GATEWAY_PORT:-8082}/readyz" || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["run"]

FROM runtime AS offline-test
COPY scripts/test-native-git.mjs scripts/test-workspace-lifecycle.mjs scripts/test-gateway.mjs scripts/test-gateway-http.mjs scripts/test-gateway-real-cli.mjs scripts/test-admin-auth.mjs scripts/test-admin-helper.mjs scripts/test-gateway-settings.mjs scripts/test-admin-ui-contract.mjs scripts/test-chatgpt-oauth.mjs scripts/test-http-session-capacity.mjs scripts/test-session-management.mjs /usr/local/bin/
ENTRYPOINT ["sh", "-c", "node /usr/local/bin/test-workspace-lifecycle.mjs && node /usr/local/bin/test-native-git.mjs && node /usr/local/bin/test-gateway.mjs && node /usr/local/bin/test-gateway-http.mjs && node /usr/local/bin/test-gateway-real-cli.mjs && node /usr/local/bin/test-admin-auth.mjs && node /usr/local/bin/test-gateway-settings.mjs && node /usr/local/bin/test-admin-ui-contract.mjs && node /usr/local/bin/test-chatgpt-oauth.mjs && node /usr/local/bin/test-http-session-capacity.mjs && node /usr/local/bin/test-session-management.mjs"]
CMD []

FROM runtime AS production
# This official image targets the Agent-OS deployment; older Compose files
# need no new environment setting. Other installations can override or clear
# this trusted origin at runtime, or build with an empty/different build arg.
ARG GATEWAY_IMAGE_PUBLIC_MCP_URL=https://cnb-mcp.agent-os.lingmiaoai.com
ENV GATEWAY_DEFAULT_PUBLIC_MCP_URL=$GATEWAY_IMAGE_PUBLIC_MCP_URL
