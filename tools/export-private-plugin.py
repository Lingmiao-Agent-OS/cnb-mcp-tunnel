#!/usr/bin/env python3
"""Generate a portable PRIVATE fixed-Bearer MCP plugin; never handles secrets."""
import argparse
import json
import re
import zipfile
from pathlib import Path
from urllib.parse import urlsplit


def manifests(url):
    if not isinstance(url, str) or re.search(r"[\s\x00-\x1f\x7f]", url) or "?" in url or "#" in url:
        raise ValueError("Use an HTTPS MCP root or /mcp URL without credentials, query or fragment")
    parsed = urlsplit(url)
    _ = parsed.port  # Validate port syntax.
    if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.password is not None or parsed.path not in ("", "/", "/mcp") or parsed.query or parsed.fragment:
        raise ValueError("Use an HTTPS MCP root or /mcp URL without credentials, query or fragment")
    return {
        "plugin.json": {
            "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            "name": "cnb-mcp-gateway",
            "version": "2.1.0",
            "description": "Private CNB gateway for repository and build tools.",
        },
        "mcp.json": {
            "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            "mcpServers": {
                "cnb": {
                    "type": "streamable-http",
                    "url": url,
                    "extensions": {
                        "com.openai": {
                            "auth": {"type": "api_key", "headerScheme": "bearer"}
                        }
                    },
                }
            },
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Public HTTPS MCP endpoint (no token)")
    parser.add_argument("--output", type=Path, default=Path("cnb-mcp-private.zip"))
    args = parser.parse_args()
    try:
        files = manifests(args.url)
        with zipfile.ZipFile(args.output, "x", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, value in files.items():
                archive.writestr(name, json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    except (ValueError, OSError) as error:
        parser.error(str(error))
    print("Created private plugin package:", args.output)
    print("No access credential is included. Enter the gateway access token only in a supported connection setup.")


if __name__ == "__main__":
    main()
