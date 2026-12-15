#!/usr/bin/env bash
# Generates .env (first run only) and brings the stack up. Usage: ./setup.sh [zone]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if [[ ! -f .env ]]; then
    iface="$(route -n get default | awk '/interface:/ {print $2}')"
    ip="$(ipconfig getifaddr "$iface")"
    cat > .env <<EOF
ZONE=${1:-mini.test}
HOST_IP=$ip
ADMIN_USER=admin
ADMIN_PASSWORD=$(openssl rand -hex 16)
EOF
    chmod 600 .env
    echo "Created .env (zone ${1:-mini.test}, IP $ip on $iface)"
fi

./agent/install.sh

set -a; source .env; set +a

colima status &>/dev/null || { echo "Colima not running: brew services start colima"; exit 1; }
docker context use colima >/dev/null

docker compose up -d --build

echo
echo "Panel:    https://admin.$ZONE  (user $ADMIN_USER, password in .env)"
echo "Next, once on this Mac (needs sudo): ./trust.sh"
