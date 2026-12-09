# WikiBot: a distributed Wikipedia chatbot (COMP6231)

A question goes into a Redis queue. One of several LangGraph workers searches a
3-node sharded, replicated Qdrant cluster (Simple English Wikipedia, gte-small
vectors), asks an LLM on OpenRouter, and checkpoints every step to Postgres
(Supabase). A live dashboard draws the whole system as it runs.

The local setup is **cloud-faithful**: it runs on kind (Kubernetes in Docker)
with the same manifests, Helm values, image, and external services that GKE will
use. See `prd.md` for the full spec and `docs/demo-runbook.md` for the demo.

## Prerequisites

- Docker Desktop with **10–12 GB RAM**, 6 CPUs, about 15 GB free disk
- `kind`, `kubectl`, `helm` (`brew install kind kubectl helm`)
- An OpenRouter API key, and a Supabase project (or `make local-db`)

## Quick start

```bash
cp .env.example .env        # fill in OPENROUTER_API_KEY, OPENROUTER_MODEL, DATABASE_URL
make cluster-up             # kind: 1 control plane + 3 nodes, local registry
make deploy                 # image, secrets, Qdrant (Helm), Redis, workers, gateway, dashboard
make check-db               # Postgres reachable from inside the cluster?
make load                   # loader Job: 224,482 passages into Qdrant (first run downloads 935 MB)
make smoke                  # "Eiffel Tower" should be in the top 3
make port-forward           # dashboard http://localhost:8080, gateway http://localhost:8000
```

`make help` lists everything. Inner dev loop: edit `app/`, then `make dev`.

## Layout

```
app/wikibot/
  config.py      env-var configuration
  jobqueue.py    Redis names (jobs stream, consumer group, cache keys)
  events.py      event stream used by the dashboard
  llm.py         the only LLM call (openrouter | stub)
  embed.py       gte-small query embedding
  search.py      the only Qdrant search (explicit coordinator pod, failover)
  graph.py       LangGraph: rewrite -> search -> check -> answer
  checkpoint.py  PostgresSaver (Supabase)
  worker.py      queue consumer, heartbeat, re-claim, resume, dead-letter
  gateway.py     /ask, cache lookup, result long-poll
  loader.py      dataset -> Qdrant (idempotent)
  dashboard/     live system diagram (server.py, model.py, static/)
  tools/         bench_scale, consistency_bench, shards, ops
infra/
  kind/          cluster config + local registry
  helm/          Qdrant values (shared + local/gke storage class)
  k8s/base       redis, worker, gateway, dashboard (+RBAC), toolbox
  k8s/jobs       loader Job + dataset cache PVC
  k8s/overlays   local (kind) and gke: image refs only (both include the chaos component, see docs/demo-runbook.md)
scripts/         demo_scale.sh, kill_worker.sh
```

## Status

**Local (kind): running.** Milestones M0–M1 in `prd.md` are done:

- Qdrant runs as a 3-peer cluster (6 shards × 2 replicas) with all 224,482 passages loaded.
- Dataset facts (vector column `embedding`, 384 dimensions, L2-normalised, 2.05 GB decompressed): `docs/evidence/data.md`.
- `make smoke` returns the Eiffel Tower article first.
- Versions are pinned: `app/requirements.txt` is a `pip freeze` of the tested image (torch is pinned in the Dockerfile), the Qdrant chart is `QDRANT_CHART_VERSION` in the Makefile, and the app image tag is the short git SHA (`<sha>-dirty` when anything under `app/` is modified or untracked), set by `make build`/`deploy`/`load`/`build-multiarch`.
- Supabase (free plan) pauses after 7 idle days and the workers then crash-loop on startup: run `make check-db` before any session and unpause the project if it fails.

**GKE: app deployed with all 224,482 passages (`docs/evidence/gke-first-deploy.md`); the cluster is paused at 0 nodes when idle.** Region `us-east1` / zone `us-east1-b` (`docs/evidence/gcp-quotas/quotas.md`); Terraform, pause and resume: `infra/terraform/README.md`.

### Using the GKE cluster (start, dashboard, stop)

The cluster is kept paused at 0 nodes; it costs about $0.25/hour while it runs (paused: only the ~15 GB of data disks). The app and the data are already deployed, so a session is: start, open the dashboard, stop.

One-time setup on each laptop (needs access to project `comp-6231-project`):

```bash
gcloud auth login
gcloud config set project comp-6231-project
export PATH="$(brew --prefix)/share/google-cloud-sdk/bin:$PATH"   # kubectl needs gke-gcloud-auth-plugin (Homebrew gcloud; add to ~/.zshrc)
make gke-credentials                       # adds the GKE context to kubeconfig and makes it current
```

**1. Start the cluster** (about 3 minutes; pods and data come back by themselves):

```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 3 \
  --zone us-east1-b --project comp-6231-project --quiet
kubectl config use-context gke_comp-6231-project_us-east1-b_wikibot
kubectl wait --for=condition=Ready node --all --timeout=10m
kubectl -n wikibot rollout status sts/qdrant --timeout=10m
kubectl -n wikibot rollout status deploy/worker --timeout=10m
make check-db                              # Supabase pauses after 7 idle days: unpause it if this fails
```

**2. Open the dashboard** with port forwarding (there is no public IP; this tunnels through kubectl):

```bash
make port-forward                          # leave it running; Ctrl-C to stop
```

Then open http://localhost:8080 (dashboard; gateway API on http://localhost:8000). The forward reconnects by itself if a pod is killed. In the dashboard: **▶ Traffic** keeps questions flowing, **☠ Kill mode** lets you click a worker, a Qdrant pod or (in **Physical** view) a machine to crash it; **↺ restore all** brings machines back. Traffic uses the real LLM (about $0.01/min); `make llm-mode MODE=stub` for long sessions. See `docs/demo-runbook.md`.

**3. Stop the cluster** when done (Ctrl-C the port-forward first):

```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 0 \
  --zone us-east1-b --project comp-6231-project --quiet
gcloud compute instances list --project comp-6231-project   # should list nothing
kubectl config use-context kind-wikibot    # back to local
```

Never leave it running overnight. Pausing keeps the Qdrant and dataset disks, so the next start has all 224,482 passages.

**Redeploying** after a code change (commit first: the image tag is the git SHA). Never use `make run`/`scripts/run.sh` on GKE (kind only):

```bash
make cloud-deploy      # amd64 image to Artifact Registry (if missing), secrets, Qdrant (standard-rwo), app
make cloud-load        # dataset into Qdrant (skips if already complete)
```

The cloud targets pin every kubectl/helm call to `gke_comp-6231-project_us-east1-b_wikibot` and refuse to run while the current context is `kind-*`, or with a `-dirty` tag. The local targets (`apply`, `deploy`, `load`, `secrets`, `qdrant`, `dev`) refuse any context that is not `kind-*`. Observation targets (`status`, `smoke`, `check-db`, the demos) act on the current context. `make render-gke` renders the gke overlay: against local it differs only in image references. Kill mode is on in both; on GKE the dashboard is reached only through `make port-forward` (http://localhost:8080), never a public IP.
