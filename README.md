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
  k8s/overlays   local (kind) and gke: image refs only
scripts/         demo_scale.sh, kill_worker.sh
```

## Status

Written but **not yet run**. Things to verify on first run (milestones M0–M1 in `prd.md`):

- Qdrant forms a 3-peer cluster on kind with the chart defaults, and survives `make qdrant-down` / `qdrant-up`.
- Loader log of the first rows: the vector column is `embedding`, the dimension is 384, and the norm (normalised or not).
- `make smoke` returns the Eiffel Tower article in the top 3.
- Versions are pinned: `app/requirements.txt` is a `pip freeze` of the tested image (torch is pinned in the Dockerfile), the Qdrant chart is `QDRANT_CHART_VERSION` in the Makefile, and the app image tag is the short git SHA (`<sha>-dirty` with uncommitted changes), set by `make build`/`deploy`/`load`/`build-multiarch`.
