#!/usr/bin/env sh
#
# `npm run migrate:attribute-graph` for the `api` image.
#
# The npm script runs the TypeScript source through ts-node, and the image has
# neither the source nor ts-node (and its root filesystem is read-only). This
# runs the compiled script with the same arguments:
#
#   docker compose exec api althistory-attribute-graph --graph <graphId> --dry-run
#   docker compose exec api althistory-attribute-graph --graph <graphId>
#
# See docs/production-deployment.md, "Upgrading a database written before
# graph scoping".
set -e

cd /app/timeline
exec node -r tsconfig-paths/register dist/scripts/attribute-graph-data.js "$@"
