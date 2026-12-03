#!/bin/bash

# start-local.sh - Start the complete Althistory system locally
# Usage: ./start-local.sh
# Press CTRL-C to stop all services

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Store PIDs for cleanup
BACKEND_PID=""
FRONTEND_PID=""

# Cleanup, on every exit. It keeps the status the script was exiting with, so
# a failure under `set -e` is not reported as success; CTRL-C (and SIGTERM) is
# a deliberate stop and exits 0.
cleanup() {
    local status=$?
    trap - EXIT
    echo ""
    echo -e "${YELLOW}Shutting down services...${NC}"

    # Kill backend if running
    if [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" 2>/dev/null; then
        echo -e "${BLUE}Stopping backend (PID: $BACKEND_PID)...${NC}"
        kill "$BACKEND_PID" 2>/dev/null || true
        wait "$BACKEND_PID" 2>/dev/null || true
        echo -e "${GREEN}Backend stopped${NC}"
    fi

    # Kill frontend if running
    if [ -n "$FRONTEND_PID" ] && kill -0 "$FRONTEND_PID" 2>/dev/null; then
        echo -e "${BLUE}Stopping frontend (PID: $FRONTEND_PID)...${NC}"
        kill "$FRONTEND_PID" 2>/dev/null || true
        wait "$FRONTEND_PID" 2>/dev/null || true
        echo -e "${GREEN}Frontend stopped${NC}"
    fi

    # Kill any remaining child processes
    jobs -p | xargs -r kill 2>/dev/null || true

    echo -e "${GREEN}All services stopped${NC}"
    exit "$status"
}

trap cleanup EXIT
trap 'exit 0' SIGINT SIGTERM

# Get the directory where the script is located
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Parse command-line options
ENABLE_TAILSCALE=false

for arg in "$@"; do
    case "$arg" in
        --tailscale|-t)
            ENABLE_TAILSCALE=true
            ;;
        --help|-h)
            echo "Usage: ./start-local.sh [options]"
            echo ""
            echo "Options:"
            echo "  --tailscale, -t    Serve the UI on this machine's Tailscale IP (tailnet only, never 0.0.0.0)."
            echo "                     The UI then carries no API key: each browser pastes one."
            echo "  --help, -h         Show this help message"
            exit 0
            ;;
    esac
done

if [ "$TAILSCALE" = "true" ] || [ "$TAILSCALE" = "1" ]; then
    ENABLE_TAILSCALE=true
fi

TAILSCALE_IP=""
TAILSCALE_HOST=""
# The MagicDNS names the UI answers to: the full name and its first label,
# lowercased (browsers send the Host header lowercased).
TAILSCALE_NAMES=""

if [ "$ENABLE_TAILSCALE" = true ]; then
    if command -v tailscale >/dev/null 2>&1; then
        TAILSCALE_IP=$(tailscale ip -4 2>/dev/null | head -n 1 || true)
        TAILSCALE_NAMES=$(tailscale status --json 2>/dev/null | node -e '
            let text = "";
            process.stdin.on("data", (chunk) => (text += chunk));
            process.stdin.on("end", () => {
                try {
                    const self = JSON.parse(text).Self || {};
                    const full = String(self.DNSName || "").replace(/\.$/, "").toLowerCase();
                    const names = [full, full.split(".")[0], String(self.HostName || "").toLowerCase()];
                    process.stdout.write([...new Set(names.filter(Boolean))].join(","));
                } catch {}
            });' 2>/dev/null || true)
        TAILSCALE_HOST=${TAILSCALE_NAMES%%,*}
    fi
    if [ -z "$TAILSCALE_IP" ] && [ -n "$CUSTOM_TAILSCALE_IP" ]; then
        TAILSCALE_IP="$CUSTOM_TAILSCALE_IP"
    fi

    # Listen on the tailnet address and nowhere else. Falling back to 0.0.0.0
    # would put the app on every network this machine is on (issue #73).
    case "$TAILSCALE_IP" in
        ""|0.0.0.0|::|"*")
            echo -e "${RED}--tailscale: no Tailscale IPv4 address for this machine.${NC}" >&2
            echo -e "${RED}  Start Tailscale (tailscale up) and check 'tailscale ip -4', or set${NC}" >&2
            echo -e "${RED}  CUSTOM_TAILSCALE_IP to the address. Not starting on 0.0.0.0 instead.${NC}" >&2
            exit 1
            ;;
    esac

    # The UI (Vite) listens on the tailnet address only. The backend stays on
    # the loopback, as in plain local mode: tailnet devices reach the API
    # through the UI's /api proxy, and this machine's CLI still finds the app
    # on 127.0.0.1 rather than writing the files beside it.
    export VITE_HOST="$TAILSCALE_IP"
    export HOST=127.0.0.1
    # Vite refuses a Host header it does not know (DNS-rebinding protection);
    # this lets the MagicDNS names through as well as the IP (vite.config.ts).
    export ALTHISTORY_DEV_ALLOWED_HOSTS="$TAILSCALE_NAMES"

    # Every tailnet request reaches the backend from Vite's proxy on the
    # loopback. Trusting that proxy's X-Forwarded-For keeps per-client limits
    # (such as the lockout after failed keys) per device, not one shared bucket.
    export TRUST_PROXY=loopback

    # Vite inlines VITE_API_KEY into the JavaScript it serves, and the key in
    # frontend/.env.local is the admin key: every tailnet visitor would get an
    # admin session. The environment beats .env.local, so this empty value
    # keeps it out of the bundle; each browser pastes a key into the UI's key
    # screen instead (it stays in that browser).
    export VITE_API_KEY=

    # Without a key in the bundle the UI asks every browser for one anyway, so
    # the entity routes ask too, rather than staying open to the whole tailnet
    # as local mode's default leaves them. API_AUTH_REQUIRED=false in the
    # environment keeps them open.
    export API_AUTH_REQUIRED="${API_AUTH_REQUIRED:-true}"

    # LOCAL_DEV_AUTH_BYPASS=true (e.g. in timeline/.env.local) would make every
    # keyless request admin -- and the tailnet's requests all arrive keyless
    # through the proxy. The environment beats .env.local, so it is off here.
    if [ "${LOCAL_DEV_AUTH_BYPASS:-}" = "true" ] || grep -qs '^LOCAL_DEV_AUTH_BYPASS=true' "$SCRIPT_DIR/timeline/.env.local" "$SCRIPT_DIR/timeline/.env"; then
        echo -e "${YELLOW}--tailscale: ignoring LOCAL_DEV_AUTH_BYPASS=true (it would make every tailnet request admin).${NC}"
    fi
    export LOCAL_DEV_AUTH_BYPASS=false
fi

echo -e "${BLUE}======================================${NC}"
echo -e "${BLUE}  Althistory Local Development Mode${NC}"
if [ "$ENABLE_TAILSCALE" = true ]; then
    echo -e "${GREEN}  Tailscale Network Access: ENABLED${NC}"
fi
echo -e "${BLUE}======================================${NC}"
echo ""

# The admin key the backend creates and the frontend sends. Reuse whichever
# .env.local already has one so the two always match; otherwise generate a
# fresh one, so no two installs share a key.
# Prints nothing, and still succeeds, when the file or the key is missing:
# this script runs under `set -e`.
env_value() {
    if [ -f "$1" ]; then
        grep -m 1 "^$2=" "$1" | cut -d= -f2-
    fi
}
LOCAL_ADMIN_KEY=$(env_value "$SCRIPT_DIR/timeline/.env.local" ADMIN_API_KEY)
if [ -z "$LOCAL_ADMIN_KEY" ]; then
    LOCAL_ADMIN_KEY=$(env_value "$SCRIPT_DIR/frontend/.env.local" VITE_API_KEY)
fi
if [ -z "$LOCAL_ADMIN_KEY" ]; then
    LOCAL_ADMIN_KEY=$(node -e "process.stdout.write('ak_' + require('crypto').randomBytes(32).toString('hex'))")
fi

# Earlier versions of this script wrote the same key into every install, and
# that key is in this repository, so anyone who reads it holds admin.
if [ "$LOCAL_ADMIN_KEY" = "ak_althistory_local_dev_admin_key" ]; then
    echo -e "${RED}Warning: this install uses the shared default admin key, which is public.${NC}"
    echo -e "${RED}  Anyone who can reach the backend can use it. To replace it, stop the${NC}"
    echo -e "${RED}  servers, delete timeline/.env.local, frontend/.env.local and${NC}"
    echo -e "${RED}  timeline/data/keys/keys.json (this also deletes any other API keys), and rerun.${NC}"
    echo ""
fi

# Ensure .env.local exists for backend with local execution enabled
if [ ! -f "$SCRIPT_DIR/timeline/.env.local" ]; then
    echo -e "${YELLOW}Creating timeline/.env.local for local development...${NC}"
    echo "LOCAL_EXECUTION_ENABLED=true" > "$SCRIPT_DIR/timeline/.env.local"
    echo "LOCAL_DATA_DIR=./data" >> "$SCRIPT_DIR/timeline/.env.local"
    echo "ADMIN_API_KEY=$LOCAL_ADMIN_KEY" >> "$SCRIPT_DIR/timeline/.env.local"
    chmod 600 "$SCRIPT_DIR/timeline/.env.local"
fi

# Ensure .env.local exists for frontend with matching local dev key and relative API base URL
if [ ! -f "$SCRIPT_DIR/frontend/.env.local" ]; then
    echo -e "${YELLOW}Creating frontend/.env.local for local development...${NC}"
    echo "VITE_API_KEY=$LOCAL_ADMIN_KEY" > "$SCRIPT_DIR/frontend/.env.local"
    chmod 600 "$SCRIPT_DIR/frontend/.env.local"
    echo "VITE_API_BASE_URL=/api" >> "$SCRIPT_DIR/frontend/.env.local"
else
    # Ensure VITE_API_BASE_URL is present so remote Tailscale clients proxy through Vite
    if ! grep -q "VITE_API_BASE_URL" "$SCRIPT_DIR/frontend/.env.local"; then
        echo "VITE_API_BASE_URL=/api" >> "$SCRIPT_DIR/frontend/.env.local"
    fi
fi

# Check if node_modules exist, if not run npm install
if [ ! -d "$SCRIPT_DIR/timeline/node_modules" ]; then
    echo -e "${YELLOW}Installing backend dependencies...${NC}"
    (cd "$SCRIPT_DIR/timeline" && npm install)
fi

if [ ! -d "$SCRIPT_DIR/frontend/node_modules" ]; then
    echo -e "${YELLOW}Installing frontend dependencies...${NC}"
    (cd "$SCRIPT_DIR/frontend" && npm install)
fi

echo ""
echo -e "${GREEN}Starting services...${NC}"
echo ""

# Start backend server
echo -e "${BLUE}[Backend]${NC} Starting on port 3000..."
(set -o pipefail; cd "$SCRIPT_DIR/timeline" && npm run dev 2>&1 | sed 's/^/[Backend] /') &
BACKEND_PID=$!

# Give backend a moment to start
sleep 2

# Start frontend server
echo -e "${BLUE}[Frontend]${NC} Starting on port 5173..."
(set -o pipefail; cd "$SCRIPT_DIR/frontend" && npm run dev 2>&1 | sed 's/^/[Frontend] /') &
FRONTEND_PID=$!

echo ""
echo -e "${GREEN}======================================${NC}"
echo -e "${GREEN}  Services started successfully!${NC}"
echo -e "${GREEN}======================================${NC}"
echo ""
echo -e "  ${BLUE}Local Access:${NC}"
if [ "$ENABLE_TAILSCALE" = true ]; then
    echo -e "    Frontend App: http://${TAILSCALE_IP}:5173 (the UI listens on the Tailscale IP only)"
else
    echo -e "    Frontend App: http://localhost:5173"
fi
echo -e "    Backend API:  http://localhost:3000 (this machine only)"
echo ""
echo -e "  ${BLUE}Admin API key:${NC} ADMIN_API_KEY in timeline/.env.local"
echo -e "    Show it: ${BLUE}grep ^ADMIN_API_KEY= timeline/.env.local | cut -d= -f2-${NC}"
echo ""

if [ "$ENABLE_TAILSCALE" = true ]; then
    echo -e "  ${GREEN}Tailscale Network Access (tailnet only):${NC}"
    echo -e "    Frontend App: ${GREEN}http://${TAILSCALE_IP}:5173${NC}"
    echo -e "    API (through the UI's proxy): ${GREEN}http://${TAILSCALE_IP}:5173/api${NC}"
    if [ -n "$TAILSCALE_HOST" ]; then
        echo -e "    MagicDNS URL: http://${TAILSCALE_HOST}:5173"
    fi
    echo ""
    echo -e "  ${YELLOW}The UI carries no API key in this mode${NC}: each browser asks for one."
    echo -e "    On your own devices, paste the admin key (above). For anyone else, create a"
    echo -e "    narrower key with it (docs/api-integration.md) -- the admin key manages keys."
    echo -e "  ${YELLOW}This is Vite's development server${NC}: for a tailnet whose devices you trust."
    echo -e "    To share the app further, deploy it (docs/production-deployment.md)."
    echo ""
else
    echo -e "  ${YELLOW}Tip:${NC} Run ${BLUE}./start-local.sh --tailscale${NC} (or ${BLUE}npm run dev:tailscale${NC}) for Tailscale access."
    echo ""
fi

echo -e "${YELLOW}Press CTRL-C to stop all services${NC}"
echo ""

# Wait for both servers. If one stops, the script keeps serving the other, as
# before; when both have stopped it exits with the status of the one that
# failed (a bare `wait` would report success after two crashes).
SERVERS_STATUS=0
wait "$BACKEND_PID" || SERVERS_STATUS=$?
wait "$FRONTEND_PID" || SERVERS_STATUS=$?
exit "$SERVERS_STATUS"
