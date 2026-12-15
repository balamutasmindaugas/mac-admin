FROM oven/bun:1.2.21-alpine
WORKDIR /app
COPY . .
# Owned by bun so the empty named volume mounted here inherits it on first use.
RUN mkdir -p /state && chown bun:bun /state
USER bun
EXPOSE 8080
CMD ["bun", "run", "server.ts"]
