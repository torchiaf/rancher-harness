# Rancher Harness – the engine and dashboard, with the agent CLIs it drives. No configuration is baked in:
#   /config            a config folder (harness.config.json, mcp/, agents/), e.g. `docker run -v ./config:/config`
#   or $RANCHER_HARNESS_CONFIG_BUNDLE   the same as flat ConfigMap keys (the Helm chart, see chart/rancher-harness)
#   /data              runs, settings, OAuth tokens, CLI logins, the checkout (volume)

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:${NODE_VERSION}-bookworm-slim
# npm packages of the agent CLIs the configuration's runners call.
ARG AGENT_CLIS="@github/copilot@latest @anthropic-ai/claude-code@latest"

# git + gh for the agents, the GitHub CLI from its official apt repository.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gnupg openssh-client jq ripgrep procps iproute2 \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# The agent CLIs, and corepack (yarn/pnpm) for the repository the agents work in.
RUN npm install -g ${AGENT_CLIS} \
 && corepack enable \
 && npm cache clean --force

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY src ./src
COPY tools ./tools
COPY builtins ./builtins
COPY langgraph.json openapi.yaml ./

RUN mkdir -p /data /config && chown node:node /data /config
USER node

ENV HOME=/data/home \
    RANCHER_HARNESS_HOST=0.0.0.0 \
    RANCHER_HARNESS_RUNS=/data/runs \
    RANCHER_HARNESS_SETTINGS=/data/harness.settings.json \
    RANCHER_HARNESS_CONFIG=/config/harness.config.json
VOLUME ["/data"]
EXPOSE 4848

HEALTHCHECK --interval=30s --timeout=5s CMD curl -fsS http://127.0.0.1:4848/healthz || exit 1
ENTRYPOINT ["node", "src/cli.ts"]
CMD ["dashboard", "--port", "4848"]
