# Build from the root of the repository:
#   docker build -f crates/server/Dockerfile -t paige-server .
FROM rust:1-bookworm AS build
WORKDIR /src
COPY . .
RUN cargo build --release --locked -p paige-server

FROM debian:bookworm-slim
# The mail service and the AI service use TLS.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 paige && install -d -o paige -m 700 /data
COPY --from=build /src/target/release/paige-server /usr/local/bin/
USER paige
ENV PAIGE_DATABASE=/data/paige-server.db PAIGE_LISTEN=0.0.0.0:8787
VOLUME /data
EXPOSE 8787
CMD ["paige-server"]
