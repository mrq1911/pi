#!/usr/bin/env bash
set -euo pipefail

# Resolve symlinks so the script can be linked into PATH.
SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"

# pi-subagents starts its children on a built pi, which this source checkout is not; the npm pi behind pi-classic is
if [[ -z "${PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT:-}" ]] && CLASSIC="$(command -v pi-classic)"; then
	CLASSIC_ROOT="$(dirname "$(dirname "$(dirname "$(readlink -f "$CLASSIC")")")")"
	if [[ -f "$CLASSIC_ROOT/package.json" ]]; then export PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT="$CLASSIC_ROOT"; fi
fi

# --import takes a module specifier, so pass the resolver as a file URL (raw paths break on #, ?, %).
RESOLVER_URL="$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "$SCRIPT_DIR/packages/coding-agent/src/experimental/source-resolver.ts")"
exec node --import "$RESOLVER_URL" "$SCRIPT_DIR/packages/coding-agent/src/experimental/vt420/main.ts" "$@"
