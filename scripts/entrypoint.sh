#!/bin/sh
set -eu
case "${1:-run}" in
  gateway)
    exec node /usr/local/bin/gateway-main.mjs
    ;;
  run|doctor)
    : "${CONTROL_PLANE_TUNNEL_ID:?Missing CONTROL_PLANE_TUNNEL_ID}"
    : "${CONTROL_PLANE_API_KEY:?Missing CONTROL_PLANE_API_KEY}"
    : "${CNB_TOKEN:?Missing CNB_TOKEN}"
    ;;
esac
if [ "$#" -eq 0 ]; then set -- run; fi
exec /usr/local/bin/tunnel-client "$@"
