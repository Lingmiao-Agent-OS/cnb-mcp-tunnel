#!/usr/bin/env bash
set -euo pipefail

# Actual Compose update against a temporary local registry, with synthetic
# credentials and an isolated named volume. Never uses production state.
image="${1:?pass locally built production image}"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
project="cnb-compose-ci-$(python3 -c 'import uuid; print(uuid.uuid4().hex[:10])')"
registry="${project}-registry"
remote=""
cleanup() {
  if [[ -n "$remote" ]]; then
    CNB_MCP_IMAGE="$remote" docker compose -p "$project" --env-file "$tmp/.env.gateway" -f "$tmp/docker-compose.gateway.yml" down -v >/dev/null 2>&1 || true
    docker image rm "$remote" >/dev/null 2>&1 || true
  fi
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
unset CNB_MCP_IMAGE
compose config --format json | python3 -c 'import json,sys; s=json.load(sys.stdin)["services"]["cnb-mcp-gateway"]; assert s["image"]=="ghcr.io/ripotala2024/cnb-mcp-tunnel:latest"; assert s["pull_policy"]=="always"; assert s["volumes"][0]["target"]=="/gateway-data"; assert s["ports"][0]["host_ip"]=="127.0.0.1"'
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
python3 -c 'import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); assert len(a["connections"])==1; assert a["connections"][0]["id"]==b["id"]; assert a["connections"][0]["enabled"] is False; assert "accessToken" not in json.dumps(a)' "$tmp/overview.json" "$tmp/created.json"
echo "PASS: Compose pull_policy always retrieved changed latest from local registry, recreated gateway and retained encrypted connection data and updated administrator password"
