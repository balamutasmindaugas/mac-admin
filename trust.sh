#!/usr/bin/env bash
# Points *.ZONE lookups at the local dnsmasq and trusts Caddy's root CA. Prompts for sudo.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
set -a; source .env; set +a

ca="$(mktemp -t mac-admin-ca).crt"
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$ca"

sudo mkdir -p /etc/resolver
printf "nameserver 127.0.0.1\nport 5300\n" | sudo tee "/etc/resolver/$ZONE" >/dev/null
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$ca"
rm -f "$ca"

echo "Resolver: /etc/resolver/$ZONE -> 127.0.0.1:5300"
echo "Trusted Caddy root CA. Restart browsers to pick it up."
