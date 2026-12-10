# CNB MCP Gateway V2 — milestone 2 candidate

This milestone adds a single-Pod supervisor for independent STDIO tunnels and a small built-in admin UI. No extra CNB repository allowlist or role layer is introduced. CNB Token remains the remote authorization boundary; existing native Git safeguards are unchanged.

## Implemented in this candidate

- One gateway process can launch multiple independent Tunnel IDs, each with its own CLI credentials, home, health port and persistent Git workspace root. Duplicate IDs within the gateway are rejected. The same ID must never be active in another deployment.
- Add, edit (name, Runtime Key, proxy, enabled state), enable and disable a connection without restarting the gateway. A distinct CNB Token or Tunnel ID requires a new connection record; this avoids accidentally exposing old local workspaces to a different credential. Old records and workspace data are retained.
- AES-256-GCM encrypted configuration on PVC, separate master key and admin bearer token in a Kubernetes Secret. Config is not returned by the API. The UI uses textContent and a restrictive CSP; the admin bearer token is in browser memory, not URL or storage. No public Ingress; use port-forward or an independently secured TLS admin endpoint.
- Persistent native Git metadata and stable workspace IDs per connection; clean shutdown no longer deletes persistent roots. Legacy run/doctor and ephemeral native Git semantics remain default.
- Automatic process exit retry and loopback readiness checks; fixed health ports assigned per active slot. Logs are bounded in-memory lifecycle events, not raw subprocess output.
- Existing per-Tunnel concurrency limit 1, per-account soft workspace disk budget 2 GiB by default; CPU, memory, and disk remain Kubernetes controls. Global FIFO admission for tools/call across HTTP and Tunnel, default 8, online adjustable (1–128); existing per-account serialization remains. Lowering the limit does not interrupt already admitted calls.

## HTTP direct access (internal trial)

Create an HTTP MCP entry in the admin page; supply only its CNB Token and name. Copy the newly generated 256-bit access token immediately. The gateway stores its SHA-256 digest (also inside the encrypted config); rotation revokes the old token and all sessions without changing the CNB credential or workspace root. Disabled accounts cannot initialize or call tools. Neither the admin token nor an MCP session ID is sufficient for HTTP access.

Use a trusted client that accepts an Authorization: Bearer header and Streamable HTTP, with endpoint http://127.0.0.1:8082/mcp when port-forwarded. Example Codex configuration (place the access token in an environment variable, never in Git):

    [mcp_servers.cnb]
    url = "http://127.0.0.1:8082/mcp"
    bearer_token_env_var = "CNB_MCP_ACCESS_TOKEN"

The current compatibility bridge supports JSON-only Streamable HTTP revisions 2025-03-26/2025-06-18/2025-11-25, virtual sessions, initialize/initialized, ping, tools/list, tools/call and session deletion. GET SSE is intentionally 405; no server push, resumability, batch, elicitation, sampling or progress/cancellation support. Newer 2026 protocol revisions require separate implementation and compatibility testing. HTTP worker initialization negotiates separately with the existing STDIO proxy; one worker per HTTP identity, multiple client sessions, idle workers retired after ten minutes. A failed or timed-out tool call is not replayed; inspect the workspace before retrying.

The global FIFO lease socket carries no tool arguments or tokens. It limits admitted tools/call across gateway-managed proxies; it is not a hard CPU/memory or Git subprocess quota. Queue cap 64 and wait deadline 60s. HTTP workers capped at 32, per-account sessions 32, global sessions 256, per-account pending requests 16; these are safety limits rather than CNB authorization. User-configurable resource limit persists in concurrency.json. The dashboard distinguishes process RSS from total Pod memory.

Keep the HTTP endpoint private during trial. Do not expose the admin UI publicly. Bearer tokens are not ChatGPT OAuth. ChatGPT direct connection still requires proper OAuth discovery, resource/audience validation and identity binding, plus TLS; prefer an established OAuth provider rather than inventing a password grant or accepting arbitrary JWTs.

## Independent test deployment

Never attach a real Tunnel ID already in use. First build a reviewed candidate image and replace the placeholder in deploy/gateway-template.yaml. Use a separate namespace or the existing cnb-tunnel-chatgpt namespace with a new name and PVC. Keep legacy deployment running.

Create GATEWAY_MASTER_KEY and GATEWAY_ADMIN_TOKEN independently with openssl rand -hex 32; create the Secret securely (do not commit its contents). Back up the master key separately; without it the encrypted config cannot be recovered.

After applying the isolated template, use:

    kubectl -n cnb-tunnel-chatgpt port-forward svc/cnb-mcp-gateway 8082:8082

Open http://127.0.0.1:8082 and enter the admin token. Docker Compose users can use docker-compose.gateway.yml with a separate .env.gateway (GATEWAY_MASTER_KEY and GATEWAY_ADMIN_TOKEN) and an explicit reviewed CNB_MCP_IMAGE; it binds the admin and HTTP MCP listener to local host only. Add test connections. Disable only the test connection to verify isolation. Before migrating an existing Tunnel ID, save and push all old ephemeral workspaces and stop the old deployment; do not run two instances with the same ID.

## Test commands

    node scripts/test-workspace-lifecycle.mjs
    node scripts/test-gateway.mjs
    node scripts/test-gateway-http.mjs
    docker build --target offline-test -t cnb-mcp-tunnel:offline-test .
    docker run --rm --network none --memory 256m --memory-swap 256m cnb-mcp-tunnel:offline-test

The fake process tests cover supervision and scheduling without real tokens. The offline image also runs test-gateway-real-cli.mjs against the actual pinned CNB CLI plus the native Git proxy through HTTP; only tool discovery, local help and empty workspace listing are invoked. This is not live CNB authorization or OpenAI connectivity. The gateway-browser CI job uses synthetic fixtures and uploads desktop/mobile/dashboard and HTTP form screenshots as gateway-ui-screenshots. Actual distinct tunnel-client connections, live CNB calls and crash recovery still require isolated integration testing.

## Remaining V2 gates — do not treat this milestone as a complete public gateway

- ChatGPT OAuth integration and live client compatibility, modern 2026 MCP revision, SSE or server-request support where needed.
- Real combined Tunnel/HTTP load test of global queue and Pod-wide resource metrics, durable audit retention, richer online diagnostics.
- Test with actual tunnel-client v0.0.22, simultaneous real distinct Tunnel IDs, credential revoke/reconnect, and CNB API calls; validate memory consumption.
- Abrupt process/Pod termination, power loss, volume recovery, orphan workspace reconciliation and PVC capacity/backup tests. Preserve old records and data; do not perform destructive migration or auto cleanup on failure.
- Same-UID subprocesses and a shared PVC are not a strong sandbox for mutually untrusted tenants. Only use trusted internal-team credentials. Local cached work does not automatically reflect a remote permission revocation; treat access disablement and credential rotation as identity boundaries. Encryption does not protect credentials from a compromised running gateway. Gateway mode requires a single writer and Recreate; no HPA or replica sharing.
- Admin TLS / network controls and security review before production. The bundled service is private, not a public MCP endpoint.

This PR is a candidate, not a production rollout. No changes to existing deployments or live credentials.
