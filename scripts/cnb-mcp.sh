#!/bin/sh
set -eu
# Do not directly pass tunnel credentials or its dedicated proxy to CNB.
unset CONTROL_PLANE_API_KEY OPENAI_API_KEY CONTROL_PLANE_HTTP_PROXY
exec node "$(dirname "$0")/cnb-mcp-main.mjs"
