#!/usr/bin/env bash
#
# Run the cloud integration suites against the running THROWAWAY test stack.
#
# `scripts/run-cloud-tests.sh` builds the production image and runs the suites
# inside it. That is the right way to verify the shipped artifact, but it is
# slow to iterate on. This script runs the same suites from a stock node image
# with the repository mounted, which is a few seconds per iteration.
#
# Requires the test stack (never the production one) to be up:
#   ./scripts/run-cloud-tests.sh --keep
# or
#   docker compose -p althistory-test -f docker-compose.test.yml up -d --wait neo4j-test redis-test
#
# DESTRUCTIVE: the suites delete every :Event and :Arc node in the database
# they are pointed at, and `database.test.ts` drops the schema. That is why
# this script joins only the test project's network (`althistory-test_default`)
# and talks to `neo4j-test`, and why the suites refuse a database that holds
# nodes they did not create.
#
# Prerequisites and assumptions:
#   - the repository's `node_modules` are installed for this platform, because
#     they are mounted into the container (a macOS checkout will not work);
#   - the container runs as root, so files it writes under `node_modules`
#     become root-owned on the host.
#
# Usage:
#   ./scripts/run-cloud-tests-fast.sh                # run the suites
#   ./scripts/run-cloud-tests-fast.sh -t "pattern"   # filter by test name
set -euo pipefail

cd "$(dirname "$0")/.."

NETWORK=althistory-test_default
if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  echo "error: the throwaway test stack is not running (no network $NETWORK). Start it with:" >&2
  echo "  ./scripts/run-cloud-tests.sh --keep" >&2
  exit 1
fi

# Fixed throwaway credentials, the same docker-compose.test.yml gives the
# test Neo4j.
PASSWORD=test_password_12345

# The exit status has to survive: the suites' failure is the point of the
# script, so `tail` must not become the status of the pipeline.
exec docker run --rm --network "$NETWORK" \
  -v "$PWD:/app" -w /app \
  -e NODE_ENV=test -e LOCAL_EXECUTION_ENABLED=false -e API_AUTH_REQUIRED=false \
  -e NEO4J_URI=bolt://neo4j-test:7687 -e NEO4J_USERNAME=neo4j -e NEO4J_PASSWORD="$PASSWORD" \
  -e NEO4J_DATABASE=neo4j \
  -e NEO4J_TEST_URI=bolt://neo4j-test:7687 -e NEO4J_TEST_USERNAME=neo4j \
  -e NEO4J_TEST_PASSWORD="$PASSWORD" -e NEO4J_TEST_DATABASE=neo4j \
  -e REDIS_HOST=redis-test -e REDIS_PORT=6379 -e REDIS_PASSWORD= \
  -e REDIS_TEST_HOST=redis-test -e REDIS_TEST_PORT=6379 -e REDIS_TEST_PASSWORD= \
  node:24-bookworm \
  bash -c 'set -o pipefail; cd timeline && npm run test:cloud -- "$@" 2>&1 | tail -"${TAIL_LINES:-80}"' _ "$@"
