#!/usr/bin/env sh
#
# Production entrypoint for the Althistory CLI inside the `api` image.
#
# `bin/althistory` in the repository runs the TypeScript source through ts-node,
# which needs the dev dependencies. The container ships only the compiled
# output, so the CLI runs `dist/cli/index.js` with the runtime path-alias
# config instead.
set -e

# The CLI talks to the server in this container and needs a key for it. A key
# the caller chose (--api-key, ALTHISTORY_API_KEY) or ADMIN_API_KEY from the
# environment comes first. When ADMIN_API_KEY is blank the server generated
# one and wrote it to the data volume; read it from there, as the server does.
if [ -z "${ALTHISTORY_API_KEY:-}" ] && [ -z "${ADMIN_API_KEY:-}" ]; then
  key_file="${LOCAL_DATA_DIR:-/data}/keys/admin-key.txt"
  if [ -r "$key_file" ]; then
    ALTHISTORY_API_KEY=$(tr -d '[:space:]' < "$key_file")
    export ALTHISTORY_API_KEY
  fi
fi

cd /app/timeline
exec node -r tsconfig-paths/register dist/cli/index.js "$@"
