#!/usr/bin/env bash
set -euo pipefail

container_env="$(docker inspect --format='{{range .Config.Env}}{{println .}}{{end}}' "$1")"
grep -Fx 'CLANKY_TRUST_PROXY=true' <<< "$container_env"
grep -Fx 'CLANKY_TRUST_PROXY_HEADERS=proto,host,prefix' <<< "$container_env"
grep -Fx 'CLANKY_TRUST_PROXY_CHAIN=first' <<< "$container_env"
