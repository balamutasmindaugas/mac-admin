#!/usr/bin/env bash
# Creates or updates .env and brings the stack up. Usage: ./setup.sh [zone]
# A zone argument replaces ZONE; HOST_IP is re-detected on every run (laptops change IPs).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

iface="$(route -n get default | awk '/interface:/ {print $2}')"
ip="$(ipconfig getifaddr "$iface")"

set_env() {
    if grep -q "^$1=" .env; then
        sed -i '' "s|^$1=.*|$1=$2|" .env
    else
        echo "$1=$2" >> .env
    fi
}

if [[ ! -f .env ]]; then
    cat > .env <<EOF
ZONE=${1:-mini.test}
HOST_IP=$ip
ADMIN_USER=admin
ADMIN_PASSWORD=$(openssl rand -hex 16)
EOF
    chmod 600 .env
    echo "Created .env"
else
    [[ -n "${1:-}" ]] && set_env ZONE "$1"
    set_env HOST_IP "$ip"
fi

./agent/install.sh

set -a; source .env; set +a
echo "Zone $ZONE -> $HOST_IP ($iface)"

colima status &>/dev/null || { echo "Colima not running: brew services start colima"; exit 1; }
docker context use colima >/dev/null

docker compose up -d --build

echo
echo "Panel:    https://admin.$ZONE  (user $ADMIN_USER, password in .env)"
echo "Next, once on this Mac (needs sudo): ./trust.sh"
echo "On the other Mac:                    ./connect.sh $ZONE $HOST_IP"
