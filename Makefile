# WikiBot: local, cloud-faithful demo on kind. `make help` lists targets.
# Same kubectl/helm commands are used on GKE; only the overlay and image differ.

CLUSTER  ?= wikibot
NS       ?= wikibot
# Image tag scheme: short git SHA of HEAD, plus "-dirty" when anything under
# app/ (the image's build context) is modified or untracked; changes elsewhere
# (docs, infra) don't affect the image and don't mark it dirty. Falls back to
# "dev" outside git. build, build-multiarch, apply, deploy, dev and load all use
# the same TAG, so the pods run exactly the image that was built. The overlays
# keep only the image name; the Makefile injects the tag when it renders them.
# Override with TAG=... if needed. Push only clean tags to Artifact Registry.
GIT_TAG  := $(shell sha=$$(git rev-parse --short HEAD 2>/dev/null) && { test -z "$$(git status --porcelain -- app 2>/dev/null)" && echo $$sha || echo $$sha-dirty; } || echo dev)
TAG      ?= $(GIT_TAG)
IMAGE_REPO ?= localhost:5001/wikibot
IMAGE    ?= $(IMAGE_REPO):$(TAG)
OVERLAY  ?= infra/k8s/overlays/local
QDRANT_VALUES_ENV ?= infra/helm/qdrant-values-local.yaml
QDRANT_CHART_VERSION ?= 1.20.1
K        := kubectl -n $(NS)
TOOL     := $(K) exec deploy/toolbox --
# Render a kustomize dir with the wikibot image tag replaced by $(TAG).
render   = kubectl kustomize $(1) | sed -E 's|^([[:space:]]*image: [^[:space:]]*/wikibot):[^[:space:]]+$$|\1:$(TAG)|'

N ?= 3
.DEFAULT_GOAL := help
.PHONY: help cluster-up cluster-down build build-multiarch secrets qdrant apply deploy load \
        dev port-forward status logs shards smoke bench bench-report demo-scale consistency-bench \
        cache-clear scale-workers kill-worker qdrant-down qdrant-up llm-mode check-db local-db render-gke print-tag run stop

help: ## list targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

# ------------------------------------------------------------- one command
run: ## EVERYTHING: start Docker/cluster if needed, build, deploy, load data once, open the dashboard
	./scripts/run.sh

stop: ## pause the demo: stop port-forwards and the cluster's containers (data is kept; make run resumes)
	-@pkill -f "port-forward svc/dashboard" 2>/dev/null; pkill -f "port-forward svc/gateway" 2>/dev/null; true
	@ids=$$(docker ps -q --filter label=io.x-k8s.kind.cluster=$(CLUSTER)); \
	 if [ -n "$$ids" ]; then docker stop $$ids >/dev/null && echo "cluster paused (make run to resume)"; else echo "cluster already stopped"; fi

# ---------------------------------------------------------------- cluster
cluster-up: ## create kind cluster (1 control plane + 3 nodes) and local registry
	./infra/kind/cluster-up.sh $(CLUSTER)

cluster-down: ## delete the kind cluster and the local registry
	kind delete cluster --name $(CLUSTER)
	-docker rm -f kind-registry

# ------------------------------------------------------------------ build
build: ## build the app image and push it to the local registry
	docker build -t $(IMAGE) app
	docker push $(IMAGE)

build-multiarch: ## (cloud step) build amd64+arm64 and push: make build-multiarch IMAGE_REPO=<artifact-registry>/wikibot
	docker buildx build --platform linux/amd64,linux/arm64 -t $(IMAGE) --push app

# ----------------------------------------------------------------- deploy
secrets: ## create/update Secret app-secrets from .env
	@test -f .env || (echo "missing .env: cp .env.example .env and fill it in" && exit 1)
	kubectl apply -f infra/k8s/base/namespace.yaml
	$(K) create secret generic app-secrets --from-env-file=.env --dry-run=client -o yaml | kubectl apply -f -

qdrant: ## install/upgrade the 3-node Qdrant cluster (official Helm chart)
	helm repo add qdrant https://qdrant.github.io/qdrant-helm >/dev/null 2>&1 || true
	helm repo update qdrant
	helm upgrade --install qdrant qdrant/qdrant -n $(NS) --create-namespace \
	  $(if $(QDRANT_CHART_VERSION),--version $(QDRANT_CHART_VERSION),) \
	  -f infra/helm/qdrant-values.yaml -f $(QDRANT_VALUES_ENV)
	@# Not `helm --wait`: Helm 4 aborts on the first pod restart, and Qdrant peers
	@# normally restart once or twice while the first peer starts listening.
	$(K) rollout status sts/qdrant --timeout=10m

apply: ## apply Redis, workers, gateway, dashboard, toolbox (image tag = TAG)
	$(call render,$(OVERLAY)) | kubectl apply -f -

deploy: build secrets qdrant apply ## everything except the dataset load
	$(K) rollout status deploy/redis deploy/gateway deploy/dashboard deploy/toolbox --timeout=5m
	$(K) rollout status deploy/worker --timeout=10m

load: ## (re)run the loader Job: full wiki_gte into Qdrant (skips if complete)
	-$(K) delete job loader --ignore-not-found
	$(call render,$(OVERLAY)/jobs) | kubectl apply -f -
	$(K) wait --for=condition=ready pod -l job-name=loader --timeout=5m || true
	$(K) logs -f job/loader

dev: build ## rebuild image and roll app pods onto it (inner dev loop)
	@# New tag (new commit): apply rolls the pods. Same tag (e.g. sha-dirty rebuilt): restart them.
	@if [ "$$($(K) get deploy/worker -o jsonpath='{.spec.template.spec.containers[0].image}')" = "$(IMAGE)" ]; then \
	   $(K) rollout restart deploy/worker deploy/gateway deploy/dashboard deploy/toolbox; \
	 else $(call render,$(OVERLAY)) | kubectl apply -f -; fi

port-forward: ## dashboard on http://localhost:8080 (gateway API on :8000)
	@echo "dashboard: http://localhost:8080   gateway: http://localhost:8000   (auto-reconnects; Ctrl-C to stop)"
	@# port-forward pins one pod and exits when it dies (kill mode does that on purpose),
	@# so each forward runs in a reconnect loop.
	@trap 'kill 0' INT TERM; \
	 (while true; do $(K) port-forward svc/dashboard 8080:8080 >/dev/null 2>&1; sleep 1; done) & \
	 (while true; do $(K) port-forward svc/gateway 8000:8000 >/dev/null 2>&1; sleep 1; done) & \
	 wait

print-tag: ## print the image tag (short git SHA) that build/deploy would use
	@echo $(TAG)

render-gke: ## render the gke overlay (M8 check: diff against local)
	$(call render,infra/k8s/overlays/gke)

# ---------------------------------------------------------------- observe
status: ## pods with their nodes
	$(K) get pods -o wide
	@$(K) get deploy,sts

logs: ## follow all worker logs
	$(K) logs -f -l app=worker --prefix --max-log-requests 10

check-db: ## verify Postgres/Supabase is reachable from the cluster
	$(TOOL) python -m wikibot.tools.ops check-db

smoke: ## sanity search, e.g. make smoke Q="Eiffel Tower"
	$(TOOL) python -m wikibot.tools.ops smoke "$(or $(Q),Eiffel Tower)"

# ------------------------------------------------------------------ demos
shards: ## feature 3: shard placement across Qdrant pods
	$(TOOL) python -m wikibot.tools.shards

bench: ## feature 1: one benchmark run, e.g. make bench LABEL=3-workers
	$(TOOL) python -m wikibot.tools.bench_scale --n $(or $(BN),60) --concurrency $(or $(BC),20) --label $(or $(LABEL),run)

bench-report: ## table of all saved benchmark runs
	$(TOOL) python -m wikibot.tools.bench_scale --report

demo-scale: ## feature 1: stub LLM, 1 worker vs 3 workers
	./scripts/demo_scale.sh

consistency-bench: ## feature 5: latency/errors per consistency setting, e.g. LABEL=one-down
	$(TOOL) python -m wikibot.tools.consistency_bench --label $(or $(LABEL),run)

cache-clear: ## feature 4: empty the answer cache
	$(TOOL) python -m wikibot.tools.ops cache-clear

scale-workers: ## scale workers: make scale-workers N=5
	$(K) scale deploy/worker --replicas=$(N)

kill-worker: ## feature 2: SIGKILL the busiest worker (or POD=<name>)
	./scripts/kill_worker.sh $(POD)

qdrant-down: ## feature 5: take qdrant-2 down (PVC kept)
	$(K) scale sts/qdrant --replicas=2

qdrant-up: ## bring qdrant-2 back
	$(K) scale sts/qdrant --replicas=3

llm-mode: ## switch workers between LLM modes: make llm-mode MODE=stub|openrouter
	$(K) set env deploy/worker LLM_MODE=$(MODE)
	$(K) rollout status deploy/worker

local-db: ## fallback Postgres outside kind (set DATABASE_URL to ...@wikibot-pg:5432/postgres)
	docker run -d --name wikibot-pg --network kind -e POSTGRES_PASSWORD=postgres postgres:16
