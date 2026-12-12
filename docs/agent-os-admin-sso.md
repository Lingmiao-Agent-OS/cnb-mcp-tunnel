# Agent-OS admin SSO (candidate)

Opt-in per-request administrator authentication behind a dedicated OAuth2 Proxy
and trusted TLS reverse proxy. The IdP is Agent-OS Keycloak. OAuth2 Proxy MUST
enforce the CNB administrator realm role; a successful generic login is not
enough. This is not MCP OAuth, and /mcp continues to accept only the existing
MCP bearer credentials.

- Set GATEWAY_SSO_PROXY_KEY to a new independent 32-byte random hex secret and
  GATEWAY_SSO_ORIGIN to the exact HTTPS admin origin (no trailing slash).
- Keep the gateway listener private. The reverse proxy overwrites
  X-Agent-OS-Admin-Key and X-Agent-OS-Admin-User only after a successful
  role-checked auth_request, strips Authorization on the SSO admin host,
  and MUST NOT forward either identity header to the MCP host. No shared
  secret in public requests or responses. For remote gateways use a private
  TLS-verified or VPN path. Preserve X-Agent-OS-CSRF from the browser;
  all writes require the exact Origin. Deny unknown admin hostnames.
- /api/admin/session returns {sso:true} only for an authorized proxy request.
  The browser never gets an admin bearer from this path. Each subsequent
  call is authenticated at the proxy. Password changes are disabled in SSO
  mode; local password login stays available over SSH port forward.
- /oauth2/sign_out?rd=/signed-out must be served by the proxy. It clears the
  proxy session; this is not immediate global logout. Keep proxy cookie TTL
  short, disable users centrally and revoke sessions where needed. Octop
  retains its own session semantics.
- Public MCP endpoint: exact / and /mcp plus the existing OAuth/discovery paths, strip all Agent-OS identity headers,
  forward Authorization unchanged. Never route these through the administrator OAuth2 Proxy.
- Before enabling production, run offline test-admin-auth.mjs and isolated
  browser tests: allowed user, denied ordinary user, wrong key, spoofed
  headers, CSRF, expired/revoked session, direct MCP, recovery password and
  OAuth proxy unavailable. Never replace a live Tunnel or delete data.

No production deployment changes in this candidate.

## Embedded management (opt-in)

Set `GATEWAY_ADMIN_FRAME_ORIGIN` to the exact trusted HTTPS console origin only after the console integration is validated. The admin HTML emits this origin in `frame-ancestors` only for a role-verified private proxy navigation (key + subject); standalone recovery, disabled SSO, wrong key and admin JS remain `frame-ancestors 'none'`. The other CSP directives and API CSRF/Origin/bearer checks are unchanged. Do not strip the upstream CSP or add permissive CORS. The console host must not itself be frameable. Keep separate origins and host-only cookies. Do not iframe the IdP login; the console's same-origin service bootstrap establishes a session in a top-level auth window and verifies it before opening `/admin`. On expired embedded SSO, return to `/_agent-os/embed`; the reverse proxy must serve that safe bootstrap route. `/mcp` is unaffected. Verify real browser framing and session renewal before production.

## Integration with V2.2 and session management

The candidate is reconciled with main d39832a6cf6375a3ee0488357358c1a21eb74a35. Root MCP, /mcp, OAuth/discovery and the self-contained /admin UI with exact inline script hash are preserved. Only the frame-ancestors directive changes for trusted SSO navigation; the recovery page and static JS deny framing. The SSO HTML uses strict-origin for browser write Origin compatibility. Reclaim previews remain one-time and expire after 120 seconds; local previews bind to local administrator session and SSO previews bind to the trusted administrator subject, in a disjoint hash namespace. Never forward the proxy key/subject on public MCP/OAuth routes. The admin hostname must route only the UI and /api, not the public OAuth/data plane. A test pass is not production deployment or real IdP/browser validation.
