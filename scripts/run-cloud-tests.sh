#!/usr/bin/env bash
#
# Run the cloud integration suites against a real, THROWAWAY Neo4j and Redis.
#
# The default test run excludes the suites that need those services. This
# script starts a Neo4j and a Redis of their own (docker-compose.test.yml, in a
# compose project named for this run, `althistory-test-<id>`), waits for their
# healthchecks, runs the excluded suites inside the same toolchain image the
# production build uses, and removes that project again.
#
# It never touches the production stack in docker-compose.yml: it needs no
# `.env`, shares no container, network or volume with it, and its cleanup stops
# only its own project -- so two runs at once do not stop each other either.
# The suites delete data, so they also refuse to start on a database that holds
# nodes they did not create (see timeline/src/test/cloud-database-guard.ts).
#
# Usage:
#   ./scripts/run-cloud-tests.sh           # start a test stack, run, remove it
#   ./scripts/run-cloud-tests.sh --keep    # leave the test Neo4j/Redis running
#                                          # (for scripts/run-cloud-tests-fast.sh)

set -euo pipefail

cd "$(dirname "$0")/.."

if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose v2 is required" >&2
  exit 1
fi

# One project per run. The name is always passed explicitly: a
# COMPOSE_PROJECT_NAME in the production `.env` would otherwise beat the
# file's own `name:`, and the empty env file keeps that `.env` out altogether.
PROJECT="althistory-test-$(date +%s)-$$"
# The runner image is this run's too: under a shared tag, a run started from
# another checkout meanwhile could rebuild it with its own code, and this run
# would test that.
export CLOUD_TESTS_IMAGE="althistory-cloud-tests:${PROJECT#althistory-test-}"
compose() {
  docker compose --project-name "$PROJECT" --file docker-compose.test.yml --env-file /dev/null "$@"
}

keep=0
if [ "${1:-}" = "--keep" ]; then
  keep=1
fi

cleanup() {
  status=$?
  if [ "$keep" -eq 1 ]; then
    echo "Leaving the test Neo4j and Redis running (--keep), as project $PROJECT."
    echo "Rerun against it:  ALTHISTORY_TEST_PROJECT=$PROJECT ./scripts/run-cloud-tests-fast.sh"
    echo "Remove it:         docker compose -p $PROJECT -f docker-compose.test.yml down -v"
  else
    compose down -v --remove-orphans
  fi
  # scripts/run-cloud-tests-fast.sh runs from a stock Node image, so even a
  # kept stack has no use for this one. A run interrupted mid-suite can leave
  # its `compose run` container behind (--keep does not take it down), and the
  # image cannot be removed while it exists: remove that first.
  docker ps -aq \
    --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.service=cloud-tests" |
    xargs -r docker rm -f >/dev/null 2>&1 || true
  if ! docker image rm "$CLOUD_TESTS_IMAGE" >/dev/null 2>&1 &&
    docker image inspect "$CLOUD_TESTS_IMAGE" >/dev/null 2>&1; then
    echo "Could not remove the runner image; remove it with: docker image rm $CLOUD_TESTS_IMAGE" >&2
  fi
  exit "$status"
}
trap cleanup EXIT

echo "Starting the throwaway Neo4j and Redis (project $PROJECT)..."
compose up -d --wait neo4j-test redis-test

echo "Running cloud integration suites..."
compose run --rm --build cloud-tests

echo "Cloud integration suites passed."
