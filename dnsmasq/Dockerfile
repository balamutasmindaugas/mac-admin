FROM alpine:3.22
RUN apk add --no-cache dnsmasq
# Answers only for the zone; anything else is refused since there is no upstream.
ENTRYPOINT ["sh", "-c", "exec dnsmasq --keep-in-foreground --no-resolv --no-hosts --log-facility=- --address=/${ZONE}/${HOST_IP}"]
