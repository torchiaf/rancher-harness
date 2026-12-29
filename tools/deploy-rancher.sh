#!/usr/bin/env bash
# Creates – or reuses, when it is already up – a Rancher to test against (e.g. for e2e tests of a UI change), logged in
# and set up as after the first-login wizard. Generic: what a configuration installs into it is up to the configuration.
#
#   deploy-rancher.sh up       ensure it is up; prints `API=<url>` and `KUBECONFIG=<file>` (its `local` cluster)
#   deploy-rancher.sh status   print `API=<url>` if it answers, exit 1 otherwise
#   deploy-rancher.sh down     delete it
#
# Where it runs:
#   - in Kubernetes (KUBERNETES_SERVICE_HOST is set, e.g. in the harness pod): a privileged pod running rancher/rancher
#     with its own k3s, in namespace $TEST_RANCHER_NAMESPACE, reached through its Service. The Helm chart creates that
#     namespace and gives the harness the rights it needs there (value `rbac.namespaces`).
#   - elsewhere: a Docker container, on https://127.0.0.1:$TEST_RANCHER_PORT.
# It is reused across runs; data is not persisted (a new pod or container starts empty).
#
# Environment: TEST_USERNAME / TEST_PASSWORD (the admin login it gets), and optionally TEST_RANCHER_IMAGE
# (default rancher/rancher:head, always pulled; e.g. rancher/rancher:v2.15-head for a release line), TEST_RANCHER_NAMESPACE (rancher-harness-test), TEST_RANCHER_PORT (8443).
set -euo pipefail

IMAGE="${TEST_RANCHER_IMAGE:-rancher/rancher:head}"
NS="${TEST_RANCHER_NAMESPACE:-rancher-harness-test}"
PORT="${TEST_RANCHER_PORT:-8443}"
USERNAME="${TEST_USERNAME:-admin}"
PASSWORD="${TEST_PASSWORD:?TEST_PASSWORD is required}"
WORK="${HOME}/.cache/deploy-rancher"
BIN="${HOME}/.local/bin"
export PATH="$BIN:$PATH"
mkdir -p "$WORK" "$BIN"

log() { echo "[deploy-rancher] $*" >&2; }

if [ -n "${KUBERNETES_SERVICE_HOST:-}" ]; then MODE=kube; URL="https://rancher-test.$NS.svc"; else MODE=docker; URL="https://127.0.0.1:$PORT"; fi

# kubectl and helm, downloaded once when missing (the harness image has neither).
ensure_cli() {
  local arch; arch=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
  if ! command -v kubectl >/dev/null; then
    log "downloading kubectl"
    curl -fsSL -o "$BIN/kubectl" "https://dl.k8s.io/release/$(curl -fsSL https://dl.k8s.io/release/stable.txt)/bin/linux/$arch/kubectl"
    chmod +x "$BIN/kubectl"
  fi
  if ! command -v helm >/dev/null; then
    log "downloading helm"
    curl -fsSL "https://get.helm.sh/helm-v3.17.3-linux-$arch.tar.gz" | tar -xz -C "$WORK" "linux-$arch/helm"
    mv "$WORK/linux-$arch/helm" "$BIN/helm"
  fi
}

pong() { [ "$(curl -sk -m 5 "$URL/ping" 2>/dev/null)" = "pong" ]; }

start_kube() {
  # The Helm chart creates the namespace, with the rights to manage what follows in it (value rbac.namespaces).
  kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Secret
metadata: { name: rancher-test-admin, namespace: $NS }
stringData: { password: "$PASSWORD" }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: rancher-test-k3s, namespace: $NS }
data:
  config.yaml: |
    cluster-cidr: 10.52.0.0/16
    service-cidr: 10.53.0.0/16
    kubelet-arg:
      - cgroups-per-qos=false
      - enforce-node-allocatable=
  nsswitch.conf: |
    hosts: files dns
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: rancher-test, namespace: $NS }
spec:
  replicas: 1
  strategy: { type: Recreate }
  selector: { matchLabels: { app: rancher-test } }
  template:
    metadata: { labels: { app: rancher-test } }
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      dnsPolicy: None
      dnsConfig: { nameservers: [1.1.1.1, 8.8.8.8] }
      containers:
        - name: rancher
          image: $IMAGE
          # Moving tags (head, v2.x-head) must match the current chart index: an old copy fails to install its charts.
          imagePullPolicy: Always
          securityContext: { privileged: true }
          env:
            - name: CATTLE_BOOTSTRAP_PASSWORD
              valueFrom: { secretKeyRef: { name: rancher-test-admin, key: password } }
            - { name: CATTLE_PASSWORD_MIN_LENGTH, value: "${#PASSWORD}" }
          ports: [{ containerPort: 443 }, { containerPort: 80 }]
          readinessProbe:
            httpGet: { path: /ping, port: 443, scheme: HTTPS }
            periodSeconds: 10
            failureThreshold: 90
          resources:
            requests: { cpu: 500m, memory: 2Gi }
            limits: { memory: 8Gi }
          volumeMounts:
            - { name: data, mountPath: /var/lib/rancher }
            - { name: k3s, mountPath: /etc/rancher/k3s/config.yaml, subPath: config.yaml }
            - { name: k3s, mountPath: /etc/nsswitch.conf, subPath: nsswitch.conf }
      volumes:
        - { name: data, emptyDir: {} }
        - { name: k3s, configMap: { name: rancher-test-k3s } }
---
apiVersion: v1
kind: Service
metadata: { name: rancher-test, namespace: $NS }
spec:
  selector: { app: rancher-test }
  ports: [{ name: https, port: 443, targetPort: 443 }, { name: http, port: 80, targetPort: 80 }]
EOF
}

start_docker() {
  if docker inspect rancher-test >/dev/null 2>&1; then docker start rancher-test >/dev/null; return; fi
  # Moving tags (head, v2.x-head) must match the current chart index: an old copy fails to install its charts.
  docker pull -q "$IMAGE" >/dev/null
  docker run -d --name rancher-test --restart=unless-stopped --privileged -p "$PORT:443" \
    -e CATTLE_BOOTSTRAP_PASSWORD="$PASSWORD" -e CATTLE_PASSWORD_MIN_LENGTH="${#PASSWORD}" "$IMAGE" >/dev/null
}

wait_pong() {
  for _ in $(seq 1 60); do pong && return 0; sleep 10; done
  log "no answer from $URL/ping after 10 minutes"; return 1
}

# A new Rancher sometimes fails to start (its k3s or a controller gets stuck): throw it away and start a fresh one.
recreate_kube() { kubectl -n "$NS" delete pod -l app=rancher-test --wait=false >/dev/null; }
recreate_docker() { docker rm -f rancher-test >/dev/null 2>&1 || true; start_docker; }

# Up and logged in, recreating it when it does not come up – at most 3 attempts.
ensure_up() {
  local attempt
  for attempt in 1 2 3; do
    if pong; then
      log "reusing $URL"
    elif [ "$attempt" = 1 ]; then
      log "starting the test Rancher ($MODE, $IMAGE)"; "start_$MODE"
    else
      log "recreating the test Rancher (attempt $attempt)"; "recreate_$MODE"; sleep 10
    fi
    wait_pong && setup_rancher && return 0
  done
  log "the test Rancher did not come up after 3 attempts"
  local limit; limit=$(cat /proc/sys/fs/inotify/max_user_instances 2>/dev/null || echo 512)
  # Its k3s then stops with "too many open files". Each Rancher takes about 40 of them.
  [ "$limit" -ge 512 ] || log "probably because this machine allows only $limit inotify instances, too few for several Ranchers: raise it there with 'sudo sysctl -w fs.inotify.max_user_instances=512'"
  return 1
}

# The UI's "Welcome to Rancher / What's new" dialog covers the page for a new user, until the user preference
# `read-whatsnew` holds the running version: set it beyond any version, as dismissing the dialog does.
dismiss_welcome() {
  local auth=(-H "Authorization: Bearer $1" -H 'content-type: application/json') me prefs
  me=$(curl -sk -m 15 "${auth[@]}" "$URL/v3/users?me=true" | jq -r '.data[0].id // empty')
  [ -n "$me" ] || { log "could not read the admin user: the welcome dialog may show"; return 0; }
  prefs=$(curl -sk -m 15 "${auth[@]}" "$URL/v1/userpreferences/$me")
  if jq -e '.id' <<<"$prefs" >/dev/null 2>&1; then
    curl -sk -m 15 -o /dev/null "${auth[@]}" -X PUT "$URL/v1/userpreferences/$me" \
      -d "$(jq '.data["read-whatsnew"] = "\"v99.0.0\"" | .data["seen-whatsnew"] = "\"v99.0.0\""' <<<"$prefs")"
  else
    curl -sk -m 15 -o /dev/null "${auth[@]}" -X POST "$URL/v1/userpreferences" \
      -d "$(jq -n --arg id "$me" '{type: "userpreference", metadata: {name: $id}, data: {"read-whatsnew": "\"v99.0.0\"", "seen-whatsnew": "\"v99.0.0\""}}')"
  fi
}

# First login, as the UI wizard would do it; then a kubeconfig of its own `local` cluster (TLS not verified: the
# certificate is self-signed for the Service name).
setup_rancher() {
  local login token=""
  # Rancher answers /ping before it accepts logins: try for up to 3 minutes.
  for _ in $(seq 1 18); do
    login=$(curl -sk -m 15 -H 'content-type: application/json' \
      -d "$(jq -n --arg u "$USERNAME" --arg p "$PASSWORD" '{username: $u, password: $p, responseType: "token"}')" \
      "$URL/v3-public/localProviders/local?action=login" || true)
    token=$(jq -r '.token // empty' <<<"$login" 2>/dev/null || true)
    [ -n "$token" ] && break
    sleep 10
  done
  [ -n "$token" ] || { log "login as $USERNAME failed: $(jq -r '.message // .' <<<"$login")"; return 1; }
  for kv in "first-login=false" "eula-agreed=$(date -u +%FT%TZ)" "telemetry-opt=out" "server-url=$URL"; do
    curl -sk -m 15 -o /dev/null -X PUT -H "Authorization: Bearer $token" -H 'content-type: application/json' \
      -d "$(jq -n --arg v "${kv#*=}" '{value: $v}')" "$URL/v3/settings/${kv%%=*}"
  done
  dismiss_welcome "$token"
  curl -sk -m 30 -X POST -H "Authorization: Bearer $token" "$URL/v3/clusters/local?action=generateKubeconfig" |
    jq -r .config > "$WORK/kubeconfig"
  chmod 600 "$WORK/kubeconfig"
  for cluster in $(KUBECONFIG="$WORK/kubeconfig" kubectl config get-clusters | tail -n +2); do
    KUBECONFIG="$WORK/kubeconfig" kubectl config unset "clusters.$cluster.certificate-authority-data" >/dev/null
    KUBECONFIG="$WORK/kubeconfig" kubectl config set-cluster "$cluster" --insecure-skip-tls-verify=true >/dev/null
  done
}

case "${1:-up}" in
  up)
    ensure_cli
    ensure_up
    echo "API=$URL"
    echo "KUBECONFIG=$WORK/kubeconfig"
    ;;
  status)
    pong && echo "API=$URL"
    ;;
  down)
    if [ "$MODE" = kube ]; then
      ensure_cli
      kubectl -n "$NS" delete deployment/rancher-test service/rancher-test secret/rancher-test-admin configmap/rancher-test-k3s --ignore-not-found
    else
      docker rm -f rancher-test
    fi
    ;;
  *) echo "usage: $0 up|status|down" >&2; exit 2 ;;
esac
