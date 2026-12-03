#!/usr/bin/env sh
#
# Production entrypoint for the Althistory CLI inside the `api` image.
#
# `bin/althistory` in the repository runs the TypeScript source through ts-node,
# which needs the dev dependencies. The container ships only the compiled
# output, so the CLI runs `dist/cli/index.js` with the runtime path-alias
# config instead.
set -e

# When ADMIN_API_KEY is blank the server generated an admin key and wrote it to
# the data volume. Hand it to the CLI as ADMIN_API_KEY, which the CLI uses only
# for the app it finds in this container -- never ALTHISTORY_API_KEY, which it
# would also send to any --url given. A key the caller chose (--api-key,
# ALTHISTORY_API_KEY) still comes first.
if [ -z "${ADMIN_API_KEY:-}" ]; then
  key_file="${LOCAL_DATA_DIR:-/data}/keys/admin-key.txt"
  if [ -r "$key_file" ]; then
    ADMIN_API_KEY=$(tr -d '[:space:]' < "$key_file")
    export ADMIN_API_KEY
  fi
fi

# Paths the caller gives are relative to where they ran the command, not to
# the directory the CLI runs from. Set on every run, as bin/althistory does: a
# value left in the environment (docker compose exec -e, an image ENV) would be
# stale.
ALTHISTORY_CWD="$PWD"
export ALTHISTORY_CWD

cd /app/timeline
exec node -r tsconfig-paths/register dist/cli/index.js "$@"
