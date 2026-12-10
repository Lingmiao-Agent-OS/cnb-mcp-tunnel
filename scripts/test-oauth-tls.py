#!/usr/bin/env python3
"""CI only: actual HTTPS reverse proxy + real CNB CLI tool discovery.
Reads a synthetic gateway access key from stdin, never follows callback to
ChatGPT and never calls a live CNB endpoint. No token is printed."""
import base64
import hashlib
import json
import re
import secrets
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    endpoint, ca_path = sys.argv[1:3]
    key = sys.stdin.read().strip()
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", key)
    context = ssl.create_default_context(cafile=ca_path)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context),
        NoRedirect())
    def send(path, payload=None, headers=None, method=None):
        request = urllib.request.Request(endpoint + path, data=payload, headers=headers or {},
                                         method=method)
        try:
            response = opener.open(request, timeout=40)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()
    def js(path, value=None, headers=None):
        return send(path, None if value is None else json.dumps(value).encode(),
                    {**(headers or {}), **({"Content-Type": "application/json"} if value is not None else {})})
    def form(path, values, headers=None):
        return send(path, urllib.parse.urlencode(values).encode(),
                    {"Content-Type": "application/x-www-form-urlencoded", **(headers or {})})
    status, headers, _ = send("/")
    assert status == 401 and endpoint + "/.well-known/oauth-protected-resource" in headers["WWW-Authenticate"]
    status, _, data = js("/.well-known/oauth-protected-resource")
    assert status == 200 and json.loads(data)["resource"] == endpoint
    status, _, data = js("/.well-known/oauth-authorization-server")
    assert status == 200 and json.loads(data)["issuer"] == endpoint
    redirect = "https://chatgpt.com/connector_platform_oauth_redirect"
    status, _, data = js("/oauth/register", {
        "redirect_uris": [redirect], "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"]})
    assert status == 201
    client = json.loads(data)["client_id"]
    verifier = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = secrets.token_urlsafe(32)
    query = urllib.parse.urlencode({
        "client_id": client, "redirect_uri": redirect, "response_type": "code",
        "resource": endpoint, "scope": "mcp", "state": state,
        "code_challenge": challenge, "code_challenge_method": "S256"})
    status, headers, data = send("/oauth/authorize?" + query)
    assert status == 200
    cookie = headers["Set-Cookie"].split(";", 1)[0]
    flow = re.search(rb'name="flow" value="([^"]+)"', data).group(1).decode()
    status, headers, _ = form("/oauth/authorize", {"flow": flow, "decision": "allow", "access_key": key},
                               {"Cookie": cookie, "Origin": endpoint})
    assert status == 303
    callback = urllib.parse.urlsplit(headers["Location"])
    assert callback.scheme + "://" + callback.netloc + callback.path == redirect
    returned = urllib.parse.parse_qs(callback.query)
    assert returned["iss"] == [endpoint] and returned["state"] == [state]
    status, _, data = form("/oauth/token", {
        "client_id": client, "grant_type": "authorization_code", "redirect_uri": redirect,
        "code": returned["code"][0], "code_verifier": verifier, "resource": endpoint})
    assert status == 200
    token = json.loads(data)["access_token"]
    auth = {"Authorization": "Bearer " + token, "Accept": "application/json, text/event-stream"}
    status, headers, data = js("/", {
        "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "fixture", "version": "1"}}}, auth)
    assert status == 200 and json.loads(data)["result"]["capabilities"]["tools"] == {}
    auth.update({"Mcp-Session-Id": headers["Mcp-Session-Id"], "Mcp-Protocol-Version": "2025-03-26"})
    status, _, _ = js("/", {"jsonrpc": "2.0", "method": "notifications/initialized"}, auth)
    assert status == 202
    status, _, data = js("/", {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}, auth)
    assert status == 200
    tools = json.loads(data)["result"]["tools"]
    assert {"cnb_run", "cnb_git_list_workspaces"} <= {tool["name"] for tool in tools}
    assert all(tool["securitySchemes"] == [{"type": "oauth2", "scopes": ["mcp"]}] for tool in tools)
    status, _, _ = send("/admin", headers=auth)
    assert status == 404
    print("PASS: real TLS proxy, DCR + PKCE browser authorization/code exchange, root MCP discovery:", len(tools), "tools")


if __name__ == "__main__":
    main()
