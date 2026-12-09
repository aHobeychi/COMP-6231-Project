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

Deploying to GKE uses its own targets; never `make run`/`scripts/run.sh` (kind only):

```bash
export PATH="$(brew --prefix)/share/google-cloud-sdk/bin:$PATH"   # kubectl needs gke-gcloud-auth-plugin (Homebrew gcloud)
make gke-credentials   # once per laptop: adds the GKE context and makes it current
make cloud-deploy      # amd64 image to Artifact Registry (if missing), secrets, Qdrant (standard-rwo), app
make cloud-load        # dataset into Qdrant
kubectl config use-context kind-wikibot   # back to local afterwards
```

The cloud targets pin every kubectl/helm call to `gke_comp-6231-project_us-east1-b_wikibot` and refuse to run while the current context is `kind-*`, or with a `-dirty` tag. The local targets (`apply`, `deploy`, `load`, `secrets`, `qdrant`, `dev`) refuse any context that is not `kind-*`. Observation targets (`status`, `smoke`, `check-db`, the demos) act on the current context. `make render-gke` renders the gke overlay: against local it differs only in image references. Kill mode is on in both; on GKE the dashboard is reached only through `make port-forward` (http://localhost:8080), never a public IP.
