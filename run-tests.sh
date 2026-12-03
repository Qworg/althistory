#!/bin/bash

# Every `cd` below is relative to the repository root, wherever this is run from.
cd "$(dirname "$0")" || exit 1

CALENDAR_EXIT=0
BACKEND_EXIT=0
FRONTEND_EXIT=0

echo "=== Running Calendar Tests (property tests, five time zones) ==="
cd calendar || exit 1
# Not an npm workspace, so a root `npm install` does not install its test tools.
if [ ! -d node_modules ]; then
  npm ci || CALENDAR_EXIT=$?
fi
npm test || CALENDAR_EXIT=$?
cd .. || exit 1

echo ""
echo "=== Running Backend Tests ==="
cd timeline || exit 1
npm test || BACKEND_EXIT=$?
cd .. || exit 1

echo ""
echo "=== Running Frontend Tests ==="
cd frontend || exit 1
npm test || FRONTEND_EXIT=$?
cd .. || exit 1

echo ""
echo "=== Test Summary ==="
echo "Calendar exit code: $CALENDAR_EXIT"
echo "Backend exit code: $BACKEND_EXIT"
echo "Frontend exit code: $FRONTEND_EXIT"

if [ $CALENDAR_EXIT -ne 0 ] || [ $BACKEND_EXIT -ne 0 ] || [ $FRONTEND_EXIT -ne 0 ]; then
  exit 1
fi
