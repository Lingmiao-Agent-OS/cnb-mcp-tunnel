#!/usr/bin/env python3
"""Offline, memory-bounded stdio tool discovery; no real tokens or network."""
import json
import queue
import subprocess
import sys
import threading
import time
import uuid

image = sys.argv[1]
limit = int(sys.argv[2])
name = "cnb-mcp-smoke-" + uuid.uuid4().hex[:10]
p = subprocess.Popen(
    ["docker", "run", "--name", name, "--memory", f"{limit}m",
     "--memory-swap", f"{limit}m", "--network", "none", "-i",
     "-e", "CNB_TOKEN=offline-smoke-test", "--entrypoint",
     "/usr/local/bin/cnb-mcp.sh", image],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
)
lines = queue.Queue()

def reader():
    for line in p.stdout:
        lines.put(line)
    lines.put(None)

threading.Thread(target=reader, daemon=True).start()

def send(payload):
    p.stdin.write(json.dumps({"jsonrpc": "2.0", **payload}) + "\n")
    p.stdin.flush()

def receive(request_id):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            line = lines.get(timeout=max(0.01, deadline - time.monotonic()))
        except queue.Empty as exc:
            raise RuntimeError("MCP response timeout") from exc
        if line is None:
            raise RuntimeError("MCP stdout closed unexpectedly")
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if msg.get("id") != request_id:
            continue
        if "error" in msg:
            raise RuntimeError("MCP request failed: " + str(msg["error"]))
        return msg["result"]
    raise RuntimeError("MCP response timeout")

try:
    send({"id": 1, "method": "initialize", "params": {
        "protocolVersion": "2024-11-05", "capabilities": {},
        "clientInfo": {"name": "offline-ci", "version": "1.0"}}})
    receive(1)
    send({"method": "notifications/initialized"})
    send({"id": 2, "method": "tools/list", "params": {}})
    tools = receive(2)["tools"]
    names = {tool["name"] for tool in tools}
    expected = {"cnb_run", "cnb_status", "cnb_login", "cnb_guide"} | {
        "cnb_git_" + name for name in ("clone", "fetch", "checkout", "status", "diff",
                                        "read", "write", "apply_patch", "commit", "push", "cleanup", "list_workspaces", "gc")
    }
    if missing := expected - names:
        raise RuntimeError("Missing MCP tools: " + ", ".join(sorted(missing)))
    peak = subprocess.run(
        ["docker", "exec", name, "cat", "/sys/fs/cgroup/memory.peak"],
        capture_output=True, text=True, check=False)
    print(f"PASS: standalone CNB MCP discovery, limit={limit}MiB, "
          f"tools={len(names)}, cgroup_peak_bytes={peak.stdout.strip() if peak.returncode == 0 else 'unavailable'}")
finally:
    subprocess.run(["docker", "rm", "-f", name], check=False,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        p.wait(timeout=10)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
