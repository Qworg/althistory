#!/usr/bin/env bash
#
# Run the cloud integration suites against the running THROWAWAY test stack.
#
# `scripts/run-cloud-tests.sh` builds the production image and runs the suites
# inside it. That is the right way to verify the shipped artifact, but it is
# slow to iterate on. This script runs the same suites from a stock node image
# with the repository mounted, which is a few seconds per iteration.
#
# Requires a test stack (never the production one) to be up:
#   ./scripts/run-cloud-tests.sh --keep
# which prints its project name. With one such stack running this script finds
# it; with several, name it: ALTHISTORY_TEST_PROJECT=althistory-test-... .
#
# DESTRUCTIVE: the suites delete every :Event and :Arc node in the database
# they are pointed at, and `database.test.ts` drops the schema. That is why
# this script joins only a test project's network (`<project>_default`) and
# talks to `neo4j-test`, and why the suites refuse a database that holds nodes
# they did not create.
#
# Prerequisites and assumptions:
#   - the repository's `node_modules` are installed for this platform, because
#     they are mounted into the container (a macOS checkout will not work);
#   - the container runs as the invoking user (`--user` with your uid and
#     gid), so what the suites write into the checkout (`timeline/data`,
#     Vitest's cache under `node_modules`) stays yours; as root it was left
#     root-owned, and the local CLI tests then failed on it with EACCES (#148).
#     Its HOME is the container's /tmp, which any user can write, and the npm
#     cache is under it.
#
# Usage:
#   ./scripts/run-cloud-tests-fast.sh                # run the suites
#   ./scripts/run-cloud-tests-fast.sh -t "pattern"   # filter by test name
set -euo pipefail

cd "$(dirname "$0")/.."

PROJECT="${ALTHISTORY_TEST_PROJECT:-}"
if [ -z "$PROJECT" ]; then
  # Projects started by run-cloud-tests.sh whose Neo4j is running.
  mapfile -t projects < <(docker ps --filter "label=com.docker.compose.service=neo4j-test" \
    --format '{{.Label "com.docker.compose.project"}}' | grep '^althistory-test' | sort -u)
  if [ "${#projects[@]}" -eq 0 ]; then
    echo "error: no throwaway test stack is running. Start one with:" >&2
    echo "  ./scripts/run-cloud-tests.sh --keep" >&2
    exit 1
  fi
  if [ "${#projects[@]}" -gt 1 ]; then
    echo "error: several test stacks are running (${projects[*]}); choose one with" >&2
    echo "  ALTHISTORY_TEST_PROJECT=<project> $0" >&2
    exit 1
  fi
  PROJECT="${projects[0]}"
fi
case "$PROJECT" in
  althistory-test*) ;;
  *)
    echo "error: $PROJECT is not a test project (althistory-test...); not joining its network." >&2
    exit 1
    ;;
esac
NETWORK="${PROJECT}_default"
if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  echo "error: no network $NETWORK; is the test stack $PROJECT running?" >&2
  exit 1
fi

# Fixed throwaway credentials, the same docker-compose.test.yml gives the
# test Neo4j.
PASSWORD=test_password_12345

# The exit status has to survive: the suites' failure is the point of the
# script, so `tail` must not become the status of the pipeline.
exec docker run --rm --network "$NETWORK" \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
  -v "$PWD:/app" -w /app \
  -e NODE_ENV=test -e LOCAL_EXECUTION_ENABLED=false -e API_AUTH_REQUIRED=false \
  -e NEO4J_URI=bolt://neo4j-test:7687 -e NEO4J_USERNAME=neo4j -e NEO4J_PASSWORD="$PASSWORD" \
  -e NEO4J_DATABASE=neo4j \
  -e NEO4J_TEST_URI=bolt://neo4j-test:7687 -e NEO4J_TEST_USERNAME=neo4j \
  -e NEO4J_TEST_PASSWORD="$PASSWORD" -e NEO4J_TEST_DATABASE=neo4j \
  -e REDIS_HOST=redis-test -e REDIS_PORT=6379 -e REDIS_PASSWORD= \
  -e REDIS_TEST_HOST=redis-test -e REDIS_TEST_PORT=6379 -e REDIS_TEST_PASSWORD= \
  -e TAIL_LINES \
  node:24-bookworm \
  bash -c 'set -o pipefail; cd timeline && npm run test:cloud -- "$@" 2>&1 | tail -"${TAIL_LINES:-80}"' _ "$@"
