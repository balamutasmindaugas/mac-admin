#!/usr/bin/env bash
# Points this Mac's ZONE at the local dnsmasq and trusts Caddy's root CA. Prompts for sudo.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
set -a; source .env; set +a

ca="$(mktemp -t mac-admin-ca).crt"
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$ca"

sudo mkdir -p /etc/resolver

# Remove resolver files left from a previous local zone (they point at this Mac's dnsmasq).
for file in /etc/resolver/*; do
    [[ -f "$file" && "$(basename "$file")" != "$ZONE" ]] || continue
    if grep -q '^nameserver 127.0.0.1$' "$file" && grep -q '^port 5300$' "$file"; then
        sudo rm "$file"
        echo "Removed old resolver $file"
    fi
done

printf "nameserver 127.0.0.1\nport 5300\n" | sudo tee "/etc/resolver/$ZONE" >/dev/null
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$ca"
rm -f "$ca"

echo "Resolver: /etc/resolver/$ZONE -> 127.0.0.1:5300"
echo "Trusted Caddy root CA. Restart browsers to pick it up."
