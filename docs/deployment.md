# Deploying to Rancher (Helm)

The harness also runs as an application in a Rancher (or any Kubernetes) cluster: one pod with the dashboard and the
orchestrator, opened through Rancher. Running it locally does not change.

- **Image**: [`Dockerfile`](../Dockerfile) – Node 24, the engine and dashboard, `git`, `gh` and the agent CLIs (build arg
  `AGENT_CLIS`). It contains no configuration. A tag `v1.2.3` publishes `ghcr.io/<owner>/rancher-harness:1.2.3` and the
  chart `oci://ghcr.io/<owner>/charts/rancher-harness` ([`release.yml`](../.github/workflows/release.yml)); [`ci.yml`](../.github/workflows/ci.yml) checks every push.
- **Chart**: [`chart/rancher-harness`](../chart/rancher-harness), created with `helm create`. It contains no configuration
  either: you give it yours as ConfigMaps.

| In the cluster | Holds | How the harness uses it |
|---|---|---|
| Config ConfigMap(s) | your config folder as a bundle: keys are its paths with `/` written as `__` (`agents__<name>__SKILL.md`) | mounted at `/config-bundle`, expanded into a folder at start |
| ConfigMap `<release>-settings` | runner defaults (`settings.json`) and the non-sensitive settings declared in the config | read and written through the Kubernetes API |
| Secret `<release>-secrets` | the secret settings declared in the config (tokens, passwords) and the MCP OAuth tokens | read and written through the Kubernetes API |
| `/data` volume | runs, CLI logins, the checkout the agents work in (the config's `checkout.repo`, cloned at start, if it has one) | a temporary `emptyDir` by default, lost when the pod restarts; `persistence.enabled=true` keeps it on a PersistentVolumeClaim |
| Service `<release>-rancher-harness` | the dashboard | opened through Rancher's service proxy (below) |
| Ingress (optional, `ingress.enabled`) | the dashboard on a host of its own, behind HTTP basic auth by default | the link Rancher shows in Service Discovery → Ingresses |

## Install

Install it with your configuration's git repository and your settings file – the same `harness.settings.json` you
use locally:

```bash
helm install harness oci://ghcr.io/<owner>/charts/rancher-harness --version <x.y.z> -n rancher-harness --create-namespace \
  --set config.git.url=https://github.com/<owner>/<my-harness-config> \
  --set-file settingsFile=./harness.settings.json
```

When the repository holds several configurations, like
[rancher-harness-configs](https://github.com/torchiaf/rancher-harness-configs), add the folder of the one to install:
`--set config.git.path=<folder>`.

## Opening the dashboard

Rancher serves it through its service proxy, behind Rancher's own login and permissions – no
Ingress, hostname or DNS needed (the install notes print the URL):

```text
https://<rancher>/k8s/clusters/<cluster-id>/api/v1/namespaces/rancher-harness/services/http:harness-rancher-harness:80/proxy/
```

`<cluster-id>` is `local` for Rancher's own cluster, else the `c-xxxxx` in the cluster's URL. The dashboard uses relative
URLs only, so it works under that path. To give it a host of its own, enable the Ingress with a name that resolves to the
cluster's ingress controller – e.g. a subdomain of the Rancher host when that is an sslip.io name – and, with
cert-manager, a certificate:

```bash
helm install … --set ingress.enabled=true --set ingress.host=harness.<rancher-ip>.sslip.io \
  --set 'ingress.annotations.cert-manager\.io/cluster-issuer=letsencrypt-prod' \
  --set 'ingress.tls[0].secretName=harness-tls' --set 'ingress.tls[0].hosts[0]=harness.<rancher-ip>.sslip.io'

# its basic auth password (ingress-nginx; Traefik ignores these annotations):
kubectl -n rancher-harness get secret harness-rancher-harness-basic-auth -o jsonpath='{.data.password}' | base64 -d
```

## The configuration

With `config.git.url` (plus optional `config.git.ref`, `config.git.path`, `config.git.exclude`), a
Helm hook Job clones the repository on every install and upgrade and creates (or replaces) the `<release>-config-git`
ConfigMap from its files (`rancher-harness bundle --apply`). Instead of, or next to, a repository:

```bash
# your own ConfigMap, referenced by name
node src/cli.ts bundle /path/to/my-harness-config --configmap my-config | kubectl apply -n rancher-harness -f -
helm install … --set 'config.existingConfigMaps={my-config}'

# or the files as values: the chart creates <release>-config
node src/cli.ts bundle /path/to/my-harness-config > config.json
helm install … -f config.json
```

From a local setup, `npm run chart:values` writes both at once to `chart.values.json` (gitignored, mode 600): the
configuration your `.env` points to as `config.files`, and your `harness.settings.json` as `settingsFile` (its local
`checkout` path is ignored in the cluster). Then:

```bash
helm install harness ./chart/rancher-harness -n rancher-harness --create-namespace -f chart.values.json
```

Several ConfigMaps are merged (e.g. one per team). Edits to them, in Rancher or with `kubectl apply`, restart the harness
once no run is executing; the dashboard waits and reloads. The git one is replaced from the repository on the next
`helm upgrade`. A bundle holds only what the harness reads – `harness.config.json`, its MCP servers file, every agent's
`agent.json` and `SKILL.md`, and a config-local `toolsDir` – not the repository's README, LICENSE or other files;
`--exclude <glob...>` leaves more out.

## Settings

`--set-file settingsFile=<harness.settings.json>` sets the runner defaults (`defaultRunner`, `runners`,
`maxIterations`) and every variable of its `env` (runner logins, agent and MCP server settings);
`--set secrets.env.<KEY>=…`, `--set settings.env.<KEY>=…` and `settings.initial` set single values and win over the
file. Values set through Helm are applied on every install and upgrade – for those keys Helm wins over the cluster –
while keys saved only from the dashboard are kept. Helm 4 applies objects server-side and refuses to overwrite a value
the harness has changed since, so upgrade with `--force-conflicts` (Helm 3 and Rancher's Apps page need nothing):

```bash
helm upgrade harness oci://ghcr.io/<owner>/charts/rancher-harness --version <x.y.z> -n rancher-harness --reuse-values --force-conflicts
```

With `RANCHER_HARNESS_SETTINGS_BACKEND=kubernetes` (set by the chart), settings saved in the dashboard or with
`npm run settings -- set` are written to the settings ConfigMap or Secret – a variable a runner, agent or MCP server
declares `secret` (or whose name looks like a token or password) goes to the Secret. Edits made in Rancher reach new runs
within 15 seconds. A Role lets the pod `get`/`patch` exactly these objects and the state ConfigMap.

## One checkout per run

In the cluster (`workspaces.perRun`, on by default) each run works in its own `git worktree`
of the checkout – `/data/workspace/runs/<run id>`, started from the latest default branch – instead of the shared
checkout, so runs never step on each other and the dashboard's New-run form has no checkout path. The config's
`checkout.setup` (e.g. `yarn install`) runs in it when it is created. A run's worktree is removed once the run passed
(publish the branch from the pipeline, e.g. with an agent that pushes it); a failed or cancelled run keeps it, so it can
be rerun from a card. Locally, runs keep using the same checkout (settings, `--checkout` or the New-run form).

A configuration without a `checkout` needs none of this: nothing is cloned at the start, and each run, also locally, works in an
empty folder of its own, `work/` in the run's folder – removed and kept in the same cases.

## Browsers and extra environment

`browserSidecar.enabled` adds a container with browsers to the pod (same network and data volume): a command runner on
`$BROWSER_SIDECAR_URL` (`http://127.0.0.1:7900`) and Chrome's DevTools endpoint on `$BROWSER_CDP_URL`
(`http://127.0.0.1:9222`), for the configuration to use (e.g. with `${BROWSER_CDP_URL:-}` in `mcp.json`). `extraEnv` adds environment variables for
the harness and its agents.

## Permissions in the cluster

`rbac.namespaces` (none by default) lists namespaces the agents of a configuration may use, e.g. to run what they test
against: the chart creates each one and lets the harness manage Deployments, Services, Secrets, ConfigMaps and pods
there – and only there. It only gives the permission; what runs there is up to the agents. The bundled
`deploy-rancher.sh` needs `--set "rbac.namespaces={rancher-harness-test}"` for its test Rancher (a privileged pod with
its own k3s, so the namespace must allow privileged pods); for another namespace, also set
`settings.env.TEST_RANCHER_NAMESPACE`. Each Rancher takes about 40 inotify instances, and Linux allows 128 per user by
default: to run more than one on a node, e.g. for several harnesses, raise it there
(`sysctl -w fs.inotify.max_user_instances=512`). `rbac.clusterRules`
adds cluster-wide permissions to the harness's ServiceAccount (ClusterRole rules), for what the agents of a configuration
do elsewhere in the cluster; none by default.

## Environment variables

Environment the image and chart use – all optional, so local runs keep their defaults: `RANCHER_HARNESS_CONFIG`,
`RANCHER_HARNESS_CONFIG_BUNDLE`, `RANCHER_HARNESS_CHECKOUT`, `RANCHER_HARNESS_HOST` (`dashboard --host`),
`RANCHER_HARNESS_ALLOWED_HOSTS` (extra accepted `Host` headers; the chart sets `*`), `RANCHER_HARNESS_SETTINGS_BACKEND` /
`_CONFIGMAP` / `_SECRET`, `RANCHER_HARNESS_STATE_CONFIGMAP` / `_DIR`, `RANCHER_HARNESS_NAMESPACE`, `RANCHER_HARNESS_RESTART_ON_CHANGE`, `RANCHER_HARNESS_WORKSPACES`
(the folder of the per-run worktrees). `GET /healthz` answers probes.
