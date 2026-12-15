#!/usr/bin/env bash
# Makes this Mac use another mac-admin Mac's addresses. Prompts for sudo.
# Usage: ./connect.sh <zone> <ip>     e.g. ./connect.sh mac.air 192.168.1.60
# Re-run with the new IP if the other Mac's address changes.
set -euo pipefail

zone="${1:?Usage: ./connect.sh <zone> <ip>}"
ip="${2:?Usage: ./connect.sh <zone> <ip>}"

dig +short +time=2 +tries=1 @"$ip" -p 5300 "admin.$zone" | grep -q . \
    || { echo "No DNS answer for admin.$zone from $ip:5300. Is the stack running there?"; exit 1; }

sudo mkdir -p /etc/resolver
printf "nameserver %s\nport 5300\n" "$ip" | sudo tee "/etc/resolver/$zone" >/dev/null
echo "Resolver: /etc/resolver/$zone -> $ip:5300"

ca="$(mktemp -t "mac-admin-$zone").crt"
curl -fsSk --resolve "admin.$zone:443:$ip" -o "$ca" "https://admin.$zone/ca.crt"
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$ca"
rm -f "$ca"

echo "Trusted $zone's CA. Restart browsers to pick it up."
