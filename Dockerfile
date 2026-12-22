# The Mainworks control-plane image.
#
# Mainworks's batch gate publishes it for each commit it verifies as ghcr.io/cryptob1/mainworks:<sha>
# (src/publish-verified.ts), which an install pulls; an install of an unpublished commit builds it
# itself. The version and the Git revision are stamped into the image so a running deployment
# reports which release it serves at /healthz; the same values are OCI labels on the image itself.
#
#   docker build --build-arg MAINWORKS_VERSION=0.1.0 --build-arg MAINWORKS_BUILD_REVISION=$(git rev-parse HEAD) -t mainworks:0.1.0 .
ARG MAINWORKS_VERSION=0.0.0-dev
ARG MAINWORKS_BUILD_REVISION=unknown

# The lockfile's install alone: the trial's browser layer mounts it, so only a lockfile change rebuilds that layer.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build

# Private-root merge trials. Nested bwrap uses unprivileged user namespaces;
# no capabilities or host control sockets are supplied to this image.
# GY-3733: the heavy layers (apt, browsers, global CLIs) come first, from a base pinned by digest,
# and the publish build reuses them from the registry cache, so an update pulls only what changed.
FROM node:24-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0 AS trial
# Reverts require merge-tree --merge-base (Git >= 2.43); trixie supplies it.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks-browsers
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap python3 python3-venv git ripgrep ca-certificates curl openssh-client openssh-server && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/local/bin/node /usr/bin/node && ln -s /usr/local/bin/npm /usr/bin/npm && ln -s /usr/local/bin/npx /usr/bin/npx \
    && touch /etc/mainworks-trial
# Use the locked Playwright version for both Chromium and its Debian libraries.
# The browser is read-only image content; sessions keep their profiles in scratch.
RUN --mount=from=deps,source=/app/node_modules,target=/opt/browser-dependencies/node_modules \
    PLAYWRIGHT_BROWSERS_PATH=/opt/mainworks-browsers node /opt/browser-dependencies/node_modules/playwright/cli.js install --with-deps chromium
# Native workspace-sandbox regression tool; no login or account is copied in.
RUN npm install --global @openai/codex@0.166.0
RUN find /usr/local/lib/node_modules/@openai -type f -name codex -exec ln -s '{}' /usr/local/bin/codex-linux-sandbox ';'
# GY-4004: every runtime a builder on an added host runs (src/remote-session.ts remoteRuntimes); its login is handed over per session, never baked in.
RUN npm install --global @anthropic-ai/claude-code@2.1.332
# GY-5149 / GY-5154: OpenCode 2.x, as the login home runs, so a resumed session opens the opencode.db it wrote; 2.x ships only as a release binary.
RUN curl -fsSL "https://github.com/anomalyco/opencode/releases/download/v2.4.5/opencode-linux-x64-baseline.tar.gz" -o /tmp/opencode.tar.gz \
    && echo "51a439e5522d4dd05c2ac8e97cf3cfddeffdc3d4116f644acb901741d940fdff  /tmp/opencode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin opencode \
    && chmod 0755 /usr/local/bin/opencode \
    && rm -f /tmp/opencode.tar.gz
# GY-4131: the browser tool a product review on an added host walks its served head with (src/browser-tool.ts browserToolVersion).
RUN npm install --global agent-browser@0.43.0
RUN arch=$(dpkg --print-architecture | sed 's/amd64/x64/') && mkdir -p /opt/cursor-agent \
    && curl -fsSL "https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/${arch}/agent-cli-package.tar.gz" | tar --strip-components=1 -xzf - -C /opt/cursor-agent \
    && ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent && ln -s /opt/cursor-agent/cursor-agent /usr/local/bin/agent
# GY-5493: pi and Antigravity CLI (agy) run on build machines too; their logins are lent per session like the others.
RUN npm install --global @mariozechner/pi-coding-agent@0.73.1
RUN curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-6126849739325440/linux-x64/cli_linux_x64.tar.gz" -o /tmp/agy.tar.gz \
    && echo "10e4b681c388e020d56f25e07c1838d5dee2a23a57b2cd36bc354c02a58d212b6cbc3b0b7e713c8acd697ac1e74317abbd60aeebb6351ae21c3a158c7ecef8be  /tmp/agy.tar.gz" | sha512sum -c - \
    && tar -xzf /tmp/agy.tar.gz -C /usr/local/bin antigravity \
    && mv /usr/local/bin/antigravity /usr/local/bin/agy && chmod 0755 /usr/local/bin/agy \
    && rm -f /tmp/agy.tar.gz
# GY-4176: pinned gitleaks for merge-trial secret scans on build machines (matches src/merge-writer/secret-scan.ts).
RUN curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz" -o /tmp/gitleaks.tar.gz \
    && echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  /tmp/gitleaks.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks \
    && chmod 0755 /usr/local/bin/gitleaks \
    && rm -f /tmp/gitleaks.tar.gz
# GY-4397: pre-warmed pnpm@10.34.9 and turbo@2.11.10 cache for merge-trial workspace tests so trials do not fetch ~30 MB from the npm registry on every run.
RUN mkdir -p /opt/mainworks-pnpm-cache /tmp/pnpm-warm \
    && printf '{"name":"warm","private":true,"packageManager":"pnpm@10.34.9","devDependencies":{"turbo":"2.11.10"}}\n' > /tmp/pnpm-warm/package.json \
    && npm_config_cache=/opt/mainworks-pnpm-cache npm_config_store_dir=/opt/mainworks-pnpm-cache/pnpm-store npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false \
       npm exec --yes -- pnpm@10.34.9 install --dir /tmp/pnpm-warm --store-dir /opt/mainworks-pnpm-cache/pnpm-store --ignore-scripts \
    && rm -rf /tmp/pnpm-warm /opt/mainworks-pnpm-cache/_cacache /opt/mainworks-pnpm-cache/_logs \
    && chmod -R a+rX /opt/mainworks-pnpm-cache
# Independent exact-math producer dependencies, immutable to the unprivileged trial.
COPY benchmarks/hard-math/oracle/requirements.txt /opt/hard-math-requirements.txt
RUN python3 -m venv /opt/mainworks-hard-math-oracle \
    && /opt/mainworks-hard-math-oracle/bin/pip install --no-cache-dir -r /opt/hard-math-requirements.txt \
    && chmod -R a-w /opt/mainworks-hard-math-oracle
ENV HARD_MATH_PYTHON=/opt/mainworks-hard-math-oracle/bin/python
# Writable by the non-root trial user (node, uid 1000) for unprivileged warm-image builds (GY-3914).
RUN mkdir -p /deps /warm && chown node:node /deps /warm
# Last, so a new commit rebuilds no layer above: the commit a published trial image was built from.
ARG MAINWORKS_BUILD_SHA=
LABEL org.opencontainers.image.revision="${MAINWORKS_BUILD_SHA}"
USER node

FROM node:24-bookworm-slim
ARG MAINWORKS_VERSION
ARG MAINWORKS_BUILD_REVISION
ARG MAINWORKS_BUILD_SHA=
WORKDIR /app
ENV NODE_ENV=production
ENV MAINWORKS_VERSION=${MAINWORKS_VERSION}
ENV MAINWORKS_BUILD_REVISION=${MAINWORKS_BUILD_REVISION}
ENV MAINWORKS_BUILD_SHA=${MAINWORKS_BUILD_SHA}
LABEL org.opencontainers.image.title="Mainworks" \
      org.opencontainers.image.description="Evidence-backed coordination for distributed software agents" \
      org.opencontainers.image.version="${MAINWORKS_VERSION}" \
      org.opencontainers.image.revision="${MAINWORKS_BUILD_REVISION}" \
      org.opencontainers.image.source="https://github.com/cryptob1/mainworks" \
      org.opencontainers.image.licenses="Apache-2.0"
# The land route fetches the base branch to judge a merge-writer landing (GY-1661), so the image carries git and openssh-client for SSH remotes.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY src ./src
COPY bin ./bin
USER node
EXPOSE 4310
CMD ["node", "dist/server.mjs"]
