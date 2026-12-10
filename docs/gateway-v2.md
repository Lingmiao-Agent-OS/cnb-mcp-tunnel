# CNB MCP Gateway V2 — milestone 1 candidate

This milestone adds a single-Pod supervisor for independent STDIO tunnels and a small built-in admin UI. No extra CNB repository allowlist or role layer is introduced. CNB Token remains the remote authorization boundary; existing native Git safeguards are unchanged.

## Implemented in this candidate

- One gateway process can launch multiple independent Tunnel IDs, each with its own CLI credentials, home, health port and persistent Git workspace root. Duplicate IDs within the gateway are rejected. The same ID must never be active in another deployment.
- Add, edit (name, Runtime Key, proxy, enabled state), enable and disable a connection without restarting the gateway. A distinct CNB Token or Tunnel ID requires a new connection record; this avoids accidentally exposing old local workspaces to a different credential. Old records and workspace data are retained.
- AES-256-GCM encrypted configuration on PVC, separate master key and admin bearer token in a Kubernetes Secret. Config is not returned by the API. The UI uses textContent and a restrictive CSP; the admin bearer token is in browser memory, not URL or storage. No public Ingress; use port-forward or an independently secured TLS admin endpoint.
- Persistent native Git metadata and stable workspace IDs per connection; clean shutdown no longer deletes persistent roots. Legacy run/doctor and ephemeral native Git semantics remain default.
- Automatic process exit retry and loopback readiness checks; fixed health ports assigned per active slot. Logs are bounded in-memory lifecycle events, not raw subprocess output.
- Existing per-Tunnel concurrency limit 1, per-account soft workspace disk budget 2 GiB by default; CPU, memory, and disk remain Kubernetes controls. No global queue yet.

## Independent test deployment

Never attach a real Tunnel ID already in use. First build a reviewed candidate image and replace the placeholder in deploy/gateway-template.yaml. Use a separate namespace or the existing cnb-tunnel-chatgpt namespace with a new name and PVC. Keep legacy deployment running.

Create GATEWAY_MASTER_KEY and GATEWAY_ADMIN_TOKEN independently with openssl rand -hex 32; create the Secret securely (do not commit its contents). Back up the master key separately; without it the encrypted config cannot be recovered.

After applying the isolated template, use:

    kubectl -n cnb-tunnel-chatgpt port-forward svc/cnb-mcp-gateway 8082:8082

Open http://127.0.0.1:8082 and enter the admin token. Add test connections. Disable only the test connection to verify isolation. Before migrating an existing Tunnel ID, save and push all old ephemeral workspaces and stop the old deployment; do not run two instances with the same ID.

## Test commands

    node scripts/test-workspace-lifecycle.mjs
    node scripts/test-gateway.mjs
    docker build --target offline-test -t cnb-mcp-tunnel:offline-test .
    docker run --rm --network none --memory 256m --memory-swap 256m cnb-mcp-tunnel:offline-test

The new gateway test uses fake child HTTP health servers, not actual OpenAI/CNB endpoints. Real pinned tunnel-client simultaneous startup, authentic tool discovery, crash recovery and browser screenshot must be verified separately.

## Remaining V2 gates — do not treat this milestone as a complete public gateway

- Streamable HTTP MCP direct access, protocol session initialization and OAuth for ChatGPT; Bearer clients.
- Global fair concurrency/queue and Pod-wide resource metrics, durable audit retention, richer online diagnostics.
- Test with actual tunnel-client v0.0.22, simultaneous real distinct Tunnel IDs, credential revoke/reconnect, and CNB API calls; validate memory consumption.
- Abrupt process/Pod termination, power loss, volume recovery, orphan workspace reconciliation and PVC capacity/backup tests. Preserve old records and data; do not perform destructive migration or auto cleanup on failure.
- Same-UID subprocesses and a shared PVC are not a strong sandbox for mutually untrusted tenants. Only use trusted internal-team credentials. Local cached work does not automatically reflect a remote permission revocation; treat access disablement and credential rotation as identity boundaries. Encryption does not protect credentials from a compromised running gateway. Gateway mode requires a single writer and Recreate; no HPA or replica sharing.
- Admin TLS / network controls and security review before production. The bundled service is private, not a public MCP endpoint.

This PR is a candidate, not a production rollout. No changes to existing deployments or live credentials.
