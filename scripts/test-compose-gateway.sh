#!/usr/bin/env bash
set -euo pipefail

# Actual Compose update against a temporary local registry, with synthetic
# credentials and an isolated named volume. Never uses production state.
image="${1:?pass locally built production image}"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
project="cnb-compose-ci-$(python3 -c 'import uuid; print(uuid.uuid4().hex[:10])')"
registry="${project}-registry"
proxy="${project}-https"
remote=""
cleanup() {
  if [[ -n "$remote" ]]; then
    CNB_MCP_IMAGE="$remote" docker compose -p "$project" --env-file "$tmp/.env.gateway" -f "$tmp/docker-compose.gateway.yml" down -v >/dev/null 2>&1 || true
    docker image rm "$remote" >/dev/null 2>&1 || true
  fi
  docker rm -f "$proxy" >/dev/null 2>&1 || true
  docker rm -f "$registry" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
cp "$repo_root/docker-compose.gateway.yml" "$tmp/"
# Test both the documented defaults and the effective override.
cat > "$tmp/.env.gateway" <<'EOF'
GATEWAY_MASTER_KEY=1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef
GATEWAY_ADMIN_TOKEN=compose-offline-test-admin-token-not-a-real-credential
GATEWAY_PUBLISH_PORT=0
EOF
chmod 600 "$tmp/.env.gateway"
compose() { docker compose -p "$project" --env-file "$tmp/.env.gateway" -f "$tmp/docker-compose.gateway.yml" "$@"; }
unset CNB_MCP_IMAGE GATEWAY_DEFAULT_PUBLIC_MCP_URL GATEWAY_PUBLIC_MCP_URL
compose config --format json | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]["cnb-mcp-gateway"]; assert s["image"]=="ghcr.io/lingmiao-agent-os/cnb-mcp-tunnel:latest"; assert s["pull_policy"]=="always"; assert s["environment"]["GATEWAY_DEFAULT_PUBLIC_MCP_URL"]=="https://cnb-mcp.agent-os.lingmiaoai.com"; assert s["volumes"][0]["target"]=="/gateway-data"; assert s["ports"][0]["host_ip"]=="127.0.0.1"'
# Simulate an existing pre-fix Compose file: omit the new domain setting.
# The production image must supply the default independently.
sed -i '/^[[:space:]]*GATEWAY_DEFAULT_PUBLIC_MCP_URL:/d' "$tmp/docker-compose.gateway.yml"
compose config --format json | python3 -c 'import json,sys; assert "GATEWAY_DEFAULT_PUBLIC_MCP_URL" not in json.load(sys.stdin)["services"]["cnb-mcp-gateway"]["environment"]'
docker run -d --name "$registry" -p 127.0.0.1::5000 registry:2 >/dev/null
port="$(docker port "$registry" 5000/tcp | sed -n 's/^127\.0\.0\.1://p' | head -n1)"
test -n "$port"
remote="127.0.0.1:$port/cnb-mcp-tunnel:latest"
export CNB_MCP_IMAGE="$remote"
for n in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$port/v2/" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$port/v2/" >/dev/null
docker tag "$image" "$remote"
docker push "$remote" >/dev/null
compose up -d --wait --wait-timeout 90
first="$(compose ps -q cnb-mcp-gateway)"
before="$(docker inspect -f '{{.Image}}' "$first")"
docker inspect "$first" | python3 -c 'import json,sys; h=json.load(sys.stdin)[0]["HostConfig"]; assert h["NanoCpus"]==4000000000,h["NanoCpus"]; assert h["Memory"]==4*1024**3,h["Memory"]; assert h["MemorySwap"]==h["Memory"],h["MemorySwap"]; assert h["PidsLimit"]==2048,h["PidsLimit"]; print("PASS: Compose applied hard CPU, RAM, swap and PID limits")'
endpoint="http://$(compose port cnb-mcp-gateway 8082)"
login_admin() {
  local password="$1"
  python3 -c 'import json,sys;print(json.dumps({"username":"admin","password":sys.argv[1]}))' "$password" \
    | curl -fsS -H 'Content-Type: application/json' --data-binary @- "$endpoint/api/admin/login" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["sessionToken"])'
}
initial_password=compose-offline-test-admin-token-not-a-real-credential
new_password=compose-updated-admin-password-not-a-real-credential
auth="Authorization: Bearer $(login_admin "$initial_password")"
# A fresh Compose deployment must publish metadata without clicking "enable".
curl -fsS "$endpoint/.well-known/oauth-authorization-server" | python3 -c 'import json,sys; a=json.load(sys.stdin); assert a["issuer"]=="https://cnb-mcp.agent-os.lingmiaoai.com"; assert a["registration_endpoint"]==a["issuer"]+"/oauth/register"; assert a["client_id_metadata_document_supported"] is True'
curl -fsS "$endpoint/.well-known/oauth-protected-resource" | python3 -c 'import json,sys; a=json.load(sys.stdin); assert a["resource"]=="https://cnb-mcp.agent-os.lingmiaoai.com"'
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d '{"publicMcpUrl":null}' "$endpoint/api/settings/public-url" | python3 -c 'import json,sys; assert json.load(sys.stdin)["publicMcpUrlSource"]=="deployment"'
echo "PASS: legacy Compose with no OAuth domain setting inherits both discovery documents from image; clearing override restores default"
curl -fsS -H "$auth" "$endpoint/api/overview" | python3 -c 'import json,sys; a=json.load(sys.stdin); assert a["concurrency"]["limit"]==32; assert a["http"]["workerLimit"]==64; r=a["resources"]; print("cgroup:",r); assert r and r["source"]=="cgroup-v2"; assert r["cpuLimitCores"]==4 and r["memoryLimitBytes"]==4*1024**3 and r["memorySwapLimitBytes"]==0 and r["pidsLimit"]==2048'
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d '{"publicMcpUrl":"https://compose.example.test/mcp"}' "$endpoint/api/settings/public-url" >/dev/null
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d '{"limit":48}' "$endpoint/api/settings" >/dev/null
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d '{"perAccount":512,"global":4096}' "$endpoint/api/settings/sessions" >/dev/null
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d '{"autoEnabled":false,"idleSeconds":1200,"initializationSeconds":90,"sweepIntervalSeconds":15}' "$endpoint/api/settings/session-recovery" >/dev/null
curl -fsS -H "$auth" -H 'Content-Type: application/json' -d '{"type":"http","name":"compose-persistence","cnbToken":"fixture-only","enabled":false}' "$endpoint/api/connections" > "$tmp/created.json"
python3 -c 'import json,sys; x=json.load(open(sys.argv[1])); assert x["id"] and x["accessToken"]' "$tmp/created.json"
python3 -c 'import json,sys;print(json.dumps({"currentPassword":sys.argv[1],"newPassword":sys.argv[2]}))' "$initial_password" "$new_password" \
  | curl -fsS -H "$auth" -H 'Content-Type: application/json' --data-binary @- "$endpoint/api/admin/password" >/dev/null
# Publish a distinct image ID under the same latest tag without changing
# the application's behavior. No manual compose pull or force-recreate.
printf 'FROM %s\nLABEL io.cnb.compose-ci.revision="second"\n' "$image" | docker build -t "$remote" - >/dev/null
after_expected="$(docker image inspect -f '{{.Id}}' "$remote")"
test "$before" != "$after_expected"
docker push "$remote" >/dev/null
# Remove the newly tagged image locally so the test proves a registry pull,
# rather than merely reusing the image built above.
docker image rm "$remote" >/dev/null
compose up -d --wait --wait-timeout 90
second="$(compose ps -q cnb-mcp-gateway)"
test "$first" != "$second"
test "$(docker inspect -f '{{.Image}}' "$second")" = "$after_expected"
endpoint="http://$(compose port cnb-mcp-gateway 8082)"
auth="Authorization: Bearer $(login_admin "$new_password")"
curl -fsS -H "$auth" "$endpoint/api/overview" > "$tmp/overview.json"
python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); assert a["publicMcpUrl"]=="https://compose.example.test"; assert a["concurrency"]["limit"]==48; assert a["http"]["accountSessionLimit"]==512 and a["http"]["sessionLimit"]==4096; assert a["http"]["sessionRecovery"]=={"autoEnabled":False,"idleSeconds":1200,"initializationSeconds":90,"sweepIntervalSeconds":15}; assert len(a["connections"])==1; assert a["connections"][0]["id"]==b["id"]; assert a["connections"][0]["enabled"] is False; assert "accessToken" not in json.dumps(a)' "$tmp/overview.json" "$tmp/created.json"
echo "PASS: Compose pull_policy always retrieved changed latest from local registry, recreated gateway and retained encrypted connection data, updated administrator password, public URL and online concurrency"


# Use a real TLS-terminating nginx with an isolated, locally trusted cert.
# This exercises the checked-in proxy template, not a simulated HTTP route.
tls_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
upstream_port="$(compose port cnb-mcp-gateway 8082 | sed -n 's/^127\.0\.0\.1://p')"
test -n "$upstream_port"
mkdir "$tmp/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=127.0.0.1' \
  -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$tmp/tls/privkey.pem" -out "$tmp/tls/fullchain.pem" >/dev/null 2>&1
sed -e "s/listen 443 ssl;/listen $tls_port ssl;/" \
  -e 's/server_name cnb-mcp.example.com;/server_name 127.0.0.1;/' \
  -e "s|127.0.0.1:8082|127.0.0.1:$upstream_port|g" \
  -e 's|/var/log/nginx/cnb-mcp-access.log|/dev/stdout|' \
  -e 's|/var/log/nginx/cnb-mcp-error.log|/dev/stderr|' \
  "$repo_root/deploy/nginx-mcp.conf.example" > "$tmp/nginx.conf"
# Simulate a generic hidden-file deny regex appearing before OAuth routes.
python3 - "$tmp/nginx.conf" <<'PY_DOTFILE'
import pathlib, sys
p=pathlib.Path(sys.argv[1])
s=p.read_text()
needle='    # Canonical root and old path;'
assert needle in s
p.write_text(s.replace(needle, '    location ~ /\\. { return 404; }\n'+needle, 1))
PY_DOTFILE
docker run -d --name "$proxy" --network host \
  -v "$tmp/nginx.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v "$tmp/tls:/etc/nginx/tls:ro" nginx:1.28-alpine >/dev/null
secure="https://127.0.0.1:$tls_port"
tls_curl() { curl -sS --max-time 20 --cacert "$tmp/tls/fullchain.pem" "$@"; }
for n in $(seq 1 30); do
  if tls_curl "$secure/" -o /dev/null 2>/dev/null; then break; fi
  sleep 1
done
test "$(tls_curl -o /dev/null -w '%{http_code}' "$secure/")" = 401
curl -fsS -X PATCH -H "$auth" -H 'Content-Type: application/json' -d "{\"publicMcpUrl\":\"$secure\"}" "$endpoint/api/settings/public-url" >/dev/null
for route in /admin /admin/ /admin.js /admin/admin.js /api/overview /api/admin/login /healthz /readyz; do
  test "$(tls_curl -o /dev/null -w '%{http_code}' -H "$auth" "$secure$route")" = 404
done
test "$(tls_curl -o /dev/null -w '%{http_code}' "$secure/mcp?token=synthetic")" = 400
test "$(tls_curl -o /dev/null -w '%{http_code}' "$secure/mcp")" = 401
test "$(tls_curl -o /dev/null -w '%{http_code}' -H "$auth" "$secure/mcp")" = 401
mcp_token="$(curl -fsS -H "$auth" -H 'Content-Type: application/json' -d '{"type":"http","name":"tls-test","cnbToken":"offline-fixture-token","enabled":true}' "$endpoint/api/connections" | python3 -c 'import json,sys;print(json.load(sys.stdin)["accessToken"])')"
mcp_auth="Authorization: Bearer $mcp_token"
tls_curl -f -D "$tmp/mcp-headers" -H "$mcp_auth" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"tls-fixture","version":"1"}}}' \
  "$secure/mcp" > "$tmp/mcp-initialize.json"
session="$(awk 'tolower($1)=="mcp-session-id:"{gsub(/\r/,"",$2);print $2}' "$tmp/mcp-headers")"
test -n "$session"
python3 -c 'import json,sys; x=json.load(open(sys.argv[1]));assert x["result"]["capabilities"]["tools"]=={}' "$tmp/mcp-initialize.json"
test "$(tls_curl -o /dev/null -w '%{http_code}' -H "$mcp_auth" -H "Mcp-Session-Id: $session" -H 'Mcp-Protocol-Version: 2025-03-26' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' "$secure/mcp")" = 202
tls_curl -f -H "$mcp_auth" -H "Mcp-Session-Id: $session" -H 'Mcp-Protocol-Version: 2025-03-26' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' "$secure/mcp" > "$tmp/mcp-tools.json"
python3 -c 'import json,sys; x=json.load(open(sys.argv[1])); names={v["name"] for v in x["result"]["tools"]};assert {"cnb_run","cnb_git_list_workspaces"}<=names;print("PASS: trusted TLS test proxy, HTTP Bearer handshake and actual CNB CLI discovery:",len(names),"tools")' "$tmp/mcp-tools.json"
# Real OAuth flow over TLS, without contacting ChatGPT or live CNB.
printf '%s' "$mcp_token" | python3 "$repo_root/scripts/test-oauth-tls.py" "$secure" "$tmp/tls/fullchain.pem"
# Verify the configured access log omits query strings and Authorization.
if docker logs "$proxy" 2>&1 | grep -F -q "$mcp_token"; then
  echo "FAIL: Bearer credential in proxy logs" >&2
  exit 1
fi
if docker logs "$proxy" 2>&1 | grep -F -q 'token=synthetic'; then
  echo "FAIL: query credential in proxy logs" >&2
  exit 1
fi
echo "PASS: public HTTPS exposes MCP and OAuth allowlist, rejects missing/wrong authentication and query credentials, admin routes remain private"


# Reproduce a trusted admin proxy that exposes only /admin and /api/*.
# This isolated nginx listener already passed the public admin-deny checks.
python3 - "$tmp/nginx.conf" <<'PY_ADMIN'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text()
needle = '    location / { return 404; }'
assert needle in s
# Reuse the existing loopback upstream; never touch any deployment config.
import re
upstream = re.search(r'proxy_pass (http://127\.0\.0\.1:\d+);', s).group(1)
p.write_text(s.replace(needle, '    location = /admin { allow 127.0.0.1; deny all; proxy_pass '+upstream+'; }\n    location ^~ /api/ { allow 127.0.0.1; deny all; proxy_pass '+upstream+'; }\n'+needle))
PY_ADMIN
docker exec "$proxy" nginx -t >/dev/null
docker exec "$proxy" nginx -s reload >/dev/null
for n in $(seq 1 20); do
  if [ "$(tls_curl -o /dev/null -w '%{http_code}' "$secure/admin")" = 200 ]; then break; fi
  sleep 1
done
tls_curl -f -D "$tmp/admin-headers" "$secure/admin" > "$tmp/admin.html"
python3 - "$tmp/admin.html" "$tmp/admin-headers" <<'PY_ADMIN'
import base64, hashlib, pathlib, re, sys
html, headers = (pathlib.Path(x).read_text() for x in sys.argv[1:])
script = re.search(r'<script>([\s\S]*?)</script>', html).group(1)
sha = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
assert "script-src 'sha256-"+sha+"'" in headers
assert "form-action 'none'" in headers
assert not re.search(r'<script\b[^>]*\bsrc=',html)
PY_ADMIN
for route in /admin/admin.js /admin.js; do
  test "$(tls_curl -o /dev/null -w '%{http_code}' "$secure$route")" = 404
done
python3 -c 'import json,sys; print(json.dumps({"username":"admin","password":sys.argv[1]}))' "$new_password" \
  | tls_curl -f -H 'Content-Type: application/json' --data-binary @- "$secure/api/admin/login" \
  | python3 -c 'import json,sys; assert json.load(sys.stdin)["sessionToken"].startswith("adm_")'
echo "PASS: actual Nginx TLS admin exact-route HTML + hashed script and JSON login; legacy JS routes denied"
