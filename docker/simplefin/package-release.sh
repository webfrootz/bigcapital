#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
release_output="${1:?Pass an output archive path}"
pnpm install --frozen-lockfile
pnpm build:shared
pnpm --dir packages/server exec nest build
pnpm --dir packages/webapp exec vite build
COPYFILE_DISABLE=1 tar -czf "$release_output" packages/server/dist packages/webapp/dist docker/simplefin/Dockerfile.server docker/simplefin/Dockerfile.webapp
