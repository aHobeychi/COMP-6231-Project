#!/usr/bin/env bash
# `make run`: bring the whole demo up from whatever state it is in, then open the dashboard.
# Safe to run again at any time: every step checks first and only does what is missing.
#
#   Docker stopped        -> starts Docker Desktop and waits for it
#   cluster missing       -> creates it (kind + local registry)
#   cluster stopped       -> restarts its node containers (data is kept)
#   code changed          -> rebuilds the image and restarts the app pods
#   Qdrant not installed  -> installs it
#   data not loaded       -> runs the loader Job (first time only, ~3 min incl. 935 MB download)
#   then                  -> port-forwards and opens http://localhost:8080 (Ctrl-C to stop forwarding)
set -euo pipefail

CLUSTER="${CLUSTER:-wikibot}"
NS="${NS:-wikibot}"
# Image tag = short git SHA (+ "-dirty"), same scheme as the Makefile.
TAG="${TAG:-$(make -s -C "$(dirname "$0")/.." --no-print-directory print-tag)}"
IMAGE="${IMAGE_REPO:-localhost:5001/wikibot}:$TAG"
EXPECTED_ROWS="${EXPECTED_ROWS:-224482}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/.run"
K="kubectl --context kind-$CLUSTER -n $NS"
cd "$ROOT"
mkdir -p "$STATE"

step() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✗ %s\033[0m\n' "$*"; exit 1; }

# ------------------------------------------------------------------ prerequisites
step "Checking prerequisites"
for t in docker kind kubectl helm curl; do command -v "$t" >/dev/null || die "$t is not installed (brew install $t)"; done
[ -f .env ] || die "missing .env: cp .env.example .env and fill in OPENROUTER_API_KEY and DATABASE_URL"
ok "tools and .env present"

# ------------------------------------------------------------------ docker
step "Docker"
if ! docker info >/dev/null 2>&1; then
  if [ "$(uname)" = "Darwin" ]; then
    warn "Docker is not running: starting Docker Desktop"
    open -a Docker
    for _ in $(seq 1 90); do docker info >/dev/null 2>&1 && break; sleep 2; done
  fi
  docker info >/dev/null 2>&1 || die "Docker did not start. Start Docker Desktop and run make run again."
fi
ok "Docker is running"

# ------------------------------------------------------------------ cluster
step "Kubernetes cluster ($CLUSTER)"
if ! kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  warn "cluster not found: creating it (about 2 min)"
  ./infra/kind/cluster-up.sh "$CLUSTER"
else
  stopped=$(docker ps -a --filter "label=io.x-k8s.kind.cluster=$CLUSTER" --filter status=exited -q)
  if [ -n "$stopped" ]; then
    warn "cluster nodes are stopped: restarting them (data is kept)"
    docker start $stopped >/dev/null
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' kind-registry 2>/dev/null || true)" != "true" ]; then
    docker start kind-registry >/dev/null 2>&1 || ./infra/kind/cluster-up.sh "$CLUSTER"
  fi
fi
kubectl config use-context "kind-$CLUSTER" >/dev/null
for _ in $(seq 1 60); do kubectl get --raw /readyz >/dev/null 2>&1 && break; sleep 2; done
kubectl wait --for=condition=Ready nodes --all --timeout=180s >/dev/null
ok "4 nodes ready"

# ------------------------------------------------------------------ image
step "App image"
# Rebuild every time: with Docker's layer cache this takes seconds when nothing changed.
# App pods are restarted only if the image actually changed.
docker build -q -t "$IMAGE" app >/dev/null
docker push -q "$IMAGE" >/dev/null 2>&1 || docker push "$IMAGE" >/dev/null
digest=$(docker inspect --format '{{index .RepoDigests 0}}' "$IMAGE" 2>/dev/null || echo "")
last=$(cat "$STATE/image-digest" 2>/dev/null || echo "")
image_changed=0
[ "$digest" != "$last" ] && image_changed=1
echo "$digest" > "$STATE/image-digest"
if [ $image_changed = 1 ]; then ok "image built and pushed (code changed)"; else ok "image unchanged"; fi

# ------------------------------------------------------------------ deploy
step "Deploying"
make -s secrets >/dev/null
ok "secrets from .env"
if helm --kube-context "kind-$CLUSTER" -n "$NS" status qdrant >/dev/null 2>&1; then
  ok "Qdrant already installed"
else
  warn "installing Qdrant (3 pods; they restart once or twice while forming the cluster, that's normal)"
  make -s qdrant
fi
deployed=$($K get deploy/worker -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)
make -s apply TAG="$TAG" >/dev/null
ok "manifests applied (image $IMAGE)"
# A new tag rolls the pods by itself; a rebuilt image under the same tag needs a restart.
if [ $image_changed = 1 ] && [ -n "$last" ] && [ "$deployed" = "$IMAGE" ]; then
  $K rollout restart deploy/worker deploy/gateway deploy/dashboard deploy/toolbox >/dev/null
  ok "app pods restarted on the new image"
fi
echo "  waiting for everything to be ready (after a restart this can take 1–2 min)…"
$K rollout status sts/qdrant --timeout=10m >/dev/null
for d in redis gateway dashboard toolbox worker; do $K rollout status deploy/$d --timeout=10m >/dev/null; done
ok "Qdrant ×3, Redis, gateway, dashboard, toolbox, workers ready"

# ------------------------------------------------------------------ external services
step "External services"
if $K exec deploy/toolbox -- python -m wikibot.tools.ops check-db >/dev/null 2>&1; then
  ok "Postgres (Supabase) reachable"
else
  warn "Postgres not reachable: Supabase free projects pause after a week idle. Restore it in the Supabase dashboard, then run make run again."
fi

# ------------------------------------------------------------------ data
step "Data"
count=$($K exec deploy/toolbox -- python - <<'PY' 2>/dev/null || echo 0
from qdrant_client import QdrantClient
from wikibot import config
try:
    c = QdrantClient(url=f"http://{config.QDRANT_HOSTS[0]}", timeout=10)
    print(c.count(config.COLLECTION, exact=True).count if c.collection_exists(config.COLLECTION) else 0)
except Exception:
    print(0)
PY
)
count=${count//[^0-9]/}
if [ "${count:-0}" -ge "$EXPECTED_ROWS" ]; then
  ok "Qdrant has $count passages"
else
  warn "Qdrant has ${count:-0}/$EXPECTED_ROWS passages: running the loader (first run downloads 935 MB)"
  make -s load TAG="$TAG"
fi

# ------------------------------------------------------------------ open
step "Opening the dashboard"
pkill -f "port-forward svc/dashboard" 2>/dev/null || true
pkill -f "port-forward svc/gateway" 2>/dev/null || true
trap 'echo; echo "Stopped port-forwarding. The cluster keeps running (make stop pauses it)."; kill 0' INT TERM
(while true; do $K port-forward svc/dashboard 8080:8080 >/dev/null 2>&1; sleep 1; done) &
(while true; do $K port-forward svc/gateway 8000:8000 >/dev/null 2>&1; sleep 1; done) &
for _ in $(seq 1 30); do curl -s -o /dev/null --max-time 2 localhost:8080/healthz && break; sleep 1; done
printf '\n\033[1;32m  WikiBot is running\033[0m\n'
echo "  dashboard  http://localhost:8080"
echo "  gateway    http://localhost:8000"
echo "  Ctrl-C stops port-forwarding · make stop pauses the cluster · docs/demo-runbook.md for the demo"
[ "$(uname)" = "Darwin" ] && open http://localhost:8080 >/dev/null 2>&1 || true
wait
