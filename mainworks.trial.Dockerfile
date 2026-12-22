ARG MAINWORKS_TRIAL_IMAGE=mainworks-trial:local
FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS modules
WORKDIR /src
COPY v3/go.mod v3/go.sum ./
RUN GOMODCACHE=/modules go mod download

FROM ${MAINWORKS_TRIAL_IMAGE}
COPY --from=modules /usr/local/go /usr/local/go
COPY --from=modules /modules/cache/download /opt/mw-v3/modules/cache/download
# Remote shards supply their own PATH including /usr/local/bin.
USER root
RUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*
RUN ln -sf /usr/local/go/bin/go /usr/local/bin/go
USER node
RUN jq --version
RUN echo '{"ok":true}' | jq -e .ok
