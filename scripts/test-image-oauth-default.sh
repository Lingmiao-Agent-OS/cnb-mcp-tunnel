#!/usr/bin/env bash
set -euo pipefail
# Test the published image itself, without any new Compose settings.
# All containers are isolated, use synthetic secrets, and have no network.
image="${1:?production image required}"
cid=""
cleanup() {
  if [[ -n "$cid" ]]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
start() {
  cleanup
  cid="$(docker run -d --network none --memory 256m --memory-swap 256m \
    -e GATEWAY_MASTER_KEY=1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef \
    -e GATEWAY_ADMIN_PASSWORD=offline-image-test-password-not-real \
    "$@" "$image" gateway)"
  ready
}
ready() {
  for n in $(seq 1 30); do
    if docker exec "$cid" curl -fsS http://127.0.0.1:8082/readyz >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Gateway did not become ready" >&2
  return 1
}
check() {
  docker exec "$cid" node --input-type=module -e '
    import assert from "node:assert/strict";
    const expected=process.argv[1],base="http://127.0.0.1:8082";
    const r=await fetch(base+"/.well-known/oauth-protected-resource");
    const a=await fetch(base+"/.well-known/oauth-authorization-server",{headers:{"X-Forwarded-Host":"untrusted.example","X-Forwarded-Proto":"https"}});
    if(!expected){
      assert.equal(r.status,503);assert.equal(a.status,503);
      assert.equal((await a.json()).error,"oauth_not_configured");
    }else{
      assert.equal(r.status,200);assert.equal(a.status,200);
      const resource=await r.json(),metadata=await a.json();
      assert.equal(resource.resource,expected);assert.deepEqual(resource.authorization_servers,[expected]);
      assert.equal(metadata.issuer,expected);
      assert.equal(metadata.registration_endpoint,expected+"/oauth/register");
      assert.equal(metadata.client_id_metadata_document_supported,true);
      const root=await fetch(base+"/");assert.equal(root.status,401);
      assert(root.headers.get("www-authenticate").includes(expected+"/.well-known/oauth-protected-resource"));
    }
  ' "$1"
}
# No GATEWAY_PUBLIC_MCP_URL or GATEWAY_DEFAULT_PUBLIC_MCP_URL was supplied.
start
check https://cnb-mcp.agent-os.lingmiaoai.com
# Old persisted null, same state format as earlier images.
docker exec "$cid" node -e 'require("node:fs").writeFileSync("/gateway-data/public-mcp-url.json",JSON.stringify({publicMcpUrl:null}),{mode:0o600})'
docker restart "$cid" >/dev/null
ready
check https://cnb-mcp.agent-os.lingmiaoai.com
echo "PASS: official production image defaults enable OAuth with legacy deployment settings, including persisted null"
start -e GATEWAY_DEFAULT_PUBLIC_MCP_URL=https://other.example.test
check https://other.example.test
start -e GATEWAY_DEFAULT_PUBLIC_MCP_URL=
check ""
echo "PASS: custom deployment origin and explicit local-only opt-out; untrusted proxy host ignored"
