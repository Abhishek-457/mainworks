# Fast Test Runner image for the V3 dashboard and guide Go packages.
# Operator only: build from a clean checkout of a trusted released main with
# the repository root as context. See v3/docs/remote.md.
FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS modules
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly \
    GOMODCACHE=/opt/mw-go/mod GOCACHE=/opt/mw-go/cache
WORKDIR /tmp/src/v3
# BuildKit reuses this layer until go.mod or go.sum changes.
COPY v3/go.mod v3/go.sum ./
RUN go mod download && go mod verify

FROM modules AS compile
COPY v3/ ./
# Seed the compiler cache at the path and settings used by mw-go-test.
# Only go build runs here, so no test result is ever cached.
RUN go build ./...

FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=readonly \
    GOPROXY=off GOSUMDB=off GOMODCACHE=/opt/mw-go/mod GOCACHE=/tmp/mw-go-cache
# No source tree, Git metadata or credentials reach this stage.
COPY --from=modules /opt/mw-go/mod /opt/mw-go/mod
COPY --from=compile /opt/mw-go/cache /opt/mw-go/seed
COPY --chmod=0444 v3/go.mod v3/go.sum /opt/mw-go/
COPY --chmod=0555 v3/docker/mw-go-test /usr/local/bin/mw-go-test
USER 65534:65534
CMD ["mw-go-test"]
