# PRD: Distributed Wikipedia Chatbot (Local, Cloud-Faithful Demo)

**Course:** COMP6231 Distributed Systems
**Source:** `project_brief.pdf`
**Scope:** a working demo on one laptop that matches the planned GKE deployment as closely as possible. It uses the same Kubernetes manifests, Helm values, container images, LLM provider, dataset, and external Postgres. The GKE run should then need only a different overlay plus Terraform, with no app or manifest rewrites.

---

## 1. Goal

Build a chatbot that answers questions from Wikipedia and shows its sources. The chatbot stays simple. What matters is that it runs as a distributed system, and that each of the five features below can be demonstrated live.

### Design principle: local mirrors cloud

| Concern | GKE (from brief) | Local (this PRD) | Same? |
|---|---|---|---|
| Orchestrator | GKE zonal cluster, 3 nodes | **kind** cluster: 1 control plane + 3 worker nodes | Same Kubernetes API, same manifests |
| Image registry | Artifact Registry | Local registry container (`localhost:5001`) wired into kind | Same pull-based flow |
| Qdrant | Official Helm chart, 3 replicas, anti-affinity | Same chart, same base values | Yes, except storage class |
| Redis | Small in-cluster pod | Same manifest | Yes |
| Workers | Deployment, 3 replicas | Same manifest | Yes |
| Gateway / demo client | Laptop via `kubectl port-forward` | Same | Yes |
| Live system dashboard | In-cluster Deployment, `kubectl port-forward` | Same manifest and RBAC | Yes |
| PostgreSQL | Supabase (outside cluster) | **Same Supabase project** (fallback: Postgres container outside kind) | Yes |
| LLM | Vertex AI Gemini (brief) → **changed to OpenRouter** | OpenRouter | Yes, identical in both |
| Query embedding | `thenlper/gte-small` inside worker pods | Same | Yes |
| Dataset | Full `wiki_gte` file via one-time loader Job | **Full file** (224,482 passages), same Job | Yes |
| Secrets | `kubectl create secret` | Same, generated from `.env` | Yes |
| Infra provisioning | Terraform | `kind create cluster` script | **No.** Only Terraform/IAM differ. |

Docker Compose is dropped. A second runtime would drift from the cloud one, and every feature demo would have two versions.

### Success criteria

From a clean clone, with Docker Desktop, `kind`, `kubectl`, and `helm` installed:

```bash
cp .env.example .env      # add OPENROUTER_API_KEY and DATABASE_URL (Supabase)
make cluster-up           # kind cluster + local registry
make deploy               # build/push image, secrets, Qdrant (Helm), Redis, workers, gateway
make load                 # loader Job: full wiki_gte into Qdrant
make port-forward         # live system dashboard at http://localhost:8080
```

Then all five features can be shown in under 15 minutes, using the same `kubectl` commands planned for GKE:

| # | Feature | Pass condition |
|---|---------|----------------|
| 1 | Horizontal scaling | `kubectl scale deploy/worker --replicas=1 → 3`: the benchmark shows at least 2.5× more questions per minute. |
| 2 | Fault tolerance | A worker pod force-killed mid-question. A **different** pod finishes the same job from the last checkpointed step, and the dashboard shows "resumed at step X". |
| 3 | Data partitioning | `make shards` shows 6 shards × 2 replicas spread across 3 Qdrant pods on 3 different kind nodes, with point counts summing to 224,482 per replica set. |
| 4 | Distributed caching | A repeat question is answered from Redis in under 50 ms, with no worker, Qdrant, or LLM involvement. |
| 5 | Replication and consistency | With one Qdrant pod down, searches still succeed. The consistency benchmark reports latency and errors per setting, with all nodes up and with one down. |

### Non-goals

- Representative performance numbers. All kind nodes share one laptop's CPU. Local figures get labelled "local, single machine".
- Terraform, IAM, GKE node pools, persistent-disk behaviour in this PRD. These can only be tested in the cloud and are now tracked as the GKE step (Trello T/C/K cards, `infra/terraform/`).
- Multi-turn chat, auth, answer-quality tuning.

---

## 2. Users

- **Presenter:** runs `make` targets and `kubectl` commands, narrates.
- **Audience:** watches the browser dashboard (worker activity, checkpoints, crashes, resumes, cache hits, Qdrant node health).
- **Developers (5):** each owns a feature and needs a fast edit, rebuild, redeploy loop.

---

## 3. Architecture

```
 Laptop
 ├─ Browser ──(kubectl port-forward 8080)──┐
 ├─ Terminal: kubectl scale/delete, make   │
 │                                         ▼
 │  ┌──────────────── kind cluster "wikibot" (3 worker nodes) ────────────────┐
 │  │  gateway (Deployment, 1)  ── cache lookup / XADD ──▶ redis (1)           │
 │  │        ▲  SSE events                                  │ stream: jobs     │
 │  │        └──────────── events / result:* ◀──────────────┤ cache:*, events  │
 │  │                                                       ▼                  │
 │  │  worker (Deployment, 1..N)  LangGraph + gte-small + OpenRouter client    │
 │  │        │ search                                                          │
 │  │        ▼                                                                 │
 │  │  qdrant-0 / qdrant-1 / qdrant-2 (StatefulSet via Helm, anti-affinity)   │
 │  │        ▲                                                                 │
 │  │  loader (Job, one-off) ◀── downloads wiki_gte.ndjson.gz from HF          │
 │  └──────────────────────────────────────────────────────────────────────────┘
 │  local registry (localhost:5001)
 └─ outside: Supabase Postgres (checkpoints) · OpenRouter (LLM) · Hugging Face (dataset, once)
```

### Components

| Component | Kind | Replicas | Notes |
|---|---|---|---|
| `qdrant` | StatefulSet (official `qdrant/qdrant` Helm chart, pinned) | 3 | `config.cluster.enabled: true`, required pod anti-affinity on `kubernetes.io/hostname`, one PVC per pod. |
| `redis` | Deployment + Service | 1 | `redis:7`, AOF off (cache/queue only). |
| `worker` | Deployment | 1–N | One image (`app/`), one job at a time per pod. |
| `gateway` | Deployment + ClusterIP Service | 1 | FastAPI: `/ask`, SSE results. Same image, different command. |
| `dashboard` | Deployment + ClusterIP Service + ServiceAccount/Role | 1 | Live system diagram (§5.8). Off the request path. Read-only Kubernetes RBAC. |
| `loader` | Job | one-off | Same image. Idempotent, safe to rerun. |
| `toolbox` | Deployment | 1 | Same image, idle. Benchmarks and operator tools run here via `kubectl exec`, so they use in-cluster network paths. |
| Postgres | external | n/a | Supabase. DSN in Secret `app-secrets`. |

Resource requests and limits are set in the **base** manifests and sized for GKE `e2-standard-2` nodes (2 vCPU, 8 GB). Local and cloud then schedule the same way.

---

## 4. Data

### 4.1 Dataset facts (verified on the Hugging Face card, 2026-11-12)

- Repo `Supabase/wikipedia-en-embeddings`, file `wiki_gte.ndjson.gz` (935 MB, gzipped NDJSON). MIT licence.
- **224,482 passages.**
- **Source is the Simple English Wikipedia dump**, not full English Wikipedia. The brief should say so.
- Schema shown in the viewer: `id` (string), `body` (string, formatted `"Title: <t> Content: <c>"`), `embedding` (float64 list). **No `title` or `url` columns.**
- Model: GTE-small (`thenlper/gte-small`, 384 dimensions). The card names the model but not the dimension or normalisation. Confirm both in M1 from the first row.

### 4.2 Loader requirements

- Runs as a Kubernetes Job. Streams the file from Hugging Face (same in cloud) into a cache PVC, then streams rows from disk. It never holds the whole file in memory.
- Parses `title` and `content` out of `body`. Builds `url = https://simple.wikipedia.org/wiki/<Title_with_underscores>`.
- Casts vectors from float64 to **float32**. Checks `len == 384` and fails loudly otherwise. Reads the vector column name from config (`VECTOR_FIELD`, default `embedding`), because the sibling minilm file uses a different column name.
- Point id is a deterministic UUIDv5 of the dataset `id`, so reruns overwrite instead of duplicating.
- Creates collection `wikipedia` if missing: size 384, **cosine** distance (safe whether or not vectors are normalised), `shard_number=6`, `replication_factor=2`, `write_consistency_factor=1`. Payload `text` stored on disk.
- Upserts in batches of 256 with `wait=true`. Logs progress events. Optional `LOAD_LIMIT` for quick dev loads; default is the full file.
- Final check: collection point count equals rows read.

### 4.3 Size check (1 GB course requirement)

935 MB compressed. Uncompressed, the float64-as-JSON vectors should make it several GB. M1 records `du` of the decompressed file and the Qdrant storage size per node for the report.

Qdrant footprint: about 345 MB of float32 vectors per copy, about 690 MB with replication 2, plus HNSW and payload. That is comfortable across 3 pods.

---

## 5. Functional requirements

### 5.1 Question lifecycle

1. Browser `POST /ask {question}` → gateway.
2. **Cache (feature 4):** normalise (lowercase, trim, collapse whitespace), hash with `sha256`, `GET cache:{hash}`. On a hit, return `{source:"cache"}` and emit `cache_hit`.
3. On a miss: `job_id` = UUID, `XADD jobs * job_id question`, return `job_id`. Browser subscribes to `GET /jobs/{job_id}/stream` (SSE).
4. **Pick up (feature 1):** workers share consumer group `workers` on stream `jobs`: `XREADGROUP COUNT 1 BLOCK 5000`.
5. **Graph** (LangGraph, Postgres checkpointer, `thread_id = job_id`):
   `rewrite` (LLM) → `search` (gte-small embed + Qdrant top-5) → `check` (score threshold; if weak and attempts < 2, loop to `rewrite`) → `answer` (LLM, cites titles and URLs).
6. **Finish:** `SET result:{job_id}` (TTL 1 h), `SET cache:{hash}` (TTL 24 h), emit `job_done`, **then** `XACK`.
7. Gateway pushes the answer and sources over SSE.

### 5.2 Fault tolerance (feature 2)

- **Heartbeat:** while a job is in flight, a background thread re-claims its message every 2 s (`XCLAIM ... 0 <id> JUSTID`), resetting the idle time, and refreshes `worker:{pod}` (TTL 5 s).
- **Reclaim:** each poll loop runs `XAUTOCLAIM jobs workers <me> 10000 0-0 COUNT 1`. A job idle for more than 10 s (its owner died) moves to a live worker.
- **Resume (brief, rule 2):** `graph.get_state(config)`. If the state has pending `next` nodes, `graph.invoke(None, config)` continues and emits `job_resumed {from_step}`. Otherwise it starts fresh.
- **Idempotent nodes (brief, rule 1):** nodes are pure apart from writes keyed by `job_id`. A rerun of a node is harmless.
- **Dead letter:** if the delivery count exceeds 3, move the job to `jobs:dead` and emit `job_failed`.
- **SIGTERM** (graceful pod delete): stop taking new jobs and do **not** ack the in-flight job, so it is reclaimed. The crash demo uses `--grace-period=0 --force` (a real SIGKILL).
- The Deployment recreates the killed pod. Recovery of the *job* must come from a different, already-running pod, which the dashboard shows by pod name.

### 5.3 Data partitioning (feature 3)

- Qdrant pods are spread one per kind node by required anti-affinity, exactly as on GKE.
- `make shards` calls `GET /collections/wikipedia/cluster` on each pod (via `kubectl exec` or a port-forward). It prints shard id → peer/pod → node → state → point count.

### 5.4 Distributed caching (feature 4)

- The Redis cache is shared by the gateway and all workers. `/ask?no_cache=1` bypasses it for benchmarks, and `make cache-clear` flushes it.
- The response includes `source` and `latency_ms`.

### 5.5 Replication and consistency (feature 5)

- `replication_factor=2` means any single pod can be lost without losing a shard.
- **Taking a node down, two ways:**
  - `kubectl scale sts/qdrant --replicas=2`: stops `qdrant-2` and keeps its PVC. It stays down until scaled back. This is the primary demo, and identical on GKE.
  - Stretch: `docker stop wikibot-worker3` stops a whole kind node, simulating a machine failure (`kubectl drain`/cordon on GKE).
- Search takes `READ_CONSISTENCY` (`1` | `majority` | `all`). Writes take `write_consistency_factor` (1 | 2) and `ordering` (`weak` | `medium` | `strong`).
- `scripts/consistency_bench.py` runs as a Job inside the cluster, so network paths match cloud. It runs M searches and M upserts to a scratch collection with the same shard layout, for each setting, with all pods up and then with one down, and prints p50/p95 and error counts. **Report observed behaviour against the pinned Qdrant version, not assumed behaviour.**
- Scaling back to 3 shows the pod rejoining with its old peer id (same PVC) and replicas returning to `Active`.

### 5.6 Horizontal scaling (feature 1)

- Workers are stateless. Scale with `kubectl scale deploy/worker --replicas=N`.
- `scripts/bench_scale.py --n 60 --concurrency 20` submits distinct questions with `no_cache=1` and reports questions per minute and p50/p95.
- `make demo-scale` runs it at 1 and 3 replicas. It defaults to `LLM_MODE=stub` so the numbers measure the system, not OpenRouter latency variance. A second run with `LLM_MODE=openrouter` goes in the report as the "real" figure.
- Stretch: KEDA `ScaledObject` on Redis stream lag (autoscaling). It works the same on kind and GKE.

### 5.7 LLM

- **Provider: OpenRouter**, OpenAI-compatible API at `https://openrouter.ai/api/v1`, used in both local and cloud. This replaces the brief's Vertex AI Gemini plan, so local and cloud call the exact same endpoint.
- Model from `OPENROUTER_MODEL`. Pick a cheap Chinese model, for example a DeepSeek or Qwen chat model. Check current prices and availability on openrouter.ai/models when choosing. Each question makes 2–4 calls of roughly 1–3k tokens, so the whole project should cost a few dollars at most.
- Set an OpenRouter credit limit on the key.
- Timeouts: 30 s per call, 2 retries with backoff on 429/5xx. The retry lives inside the node, so it stays idempotent.
- `LLM_MODE`: `openrouter` (default for the demo) | `stub` (fixed delay `STUB_DELAY_SECONDS`, canned text, used by benchmarks and crash timing).
- All LLM calls go through `app/llm.py`, all searches through `app/search.py`.

### 5.8 Live system dashboard

A live diagram of the whole running system. It is the centrepiece of the demo and ships **unchanged** to GKE: same image, same manifest, reached the same way (`kubectl port-forward`).

#### 5.8.1 What it shows

The main view is an animated architecture diagram laid out like the brief's page 2 figure, drawn from live state rather than a static picture:

```
 [Client/chat] ─▶ [Gateway] ─▶ [Redis: queue ▮▮▮▯ | cache 62% hit] ─▶ [Workers: w-7f2 ● w-a91 ● w-c03 ◌ spawning]
                                                                          │            │             │
                                         [Postgres (Supabase) ✓ 41 ckpts] ◀┘   [OpenRouter: deepseek… 2 in flight]
                                                                          ▼
                              [qdrant-0 ■■ ■■] [qdrant-1 ■■ ■■] [qdrant-2 ✕ down]   (shard chips, replicas)
```

| Element | Live state shown | Source |
|---|---|---|
| **Client / gateway** | Requests per second, cache-hit vs miss path. | Events |
| **Queue** (Redis stream `jobs`) | Waiting jobs as chips, in order, coloured per job. Per-worker pending (claimed, unacked) jobs. Consumer-group lag. Dead-letter count. | `XLEN`, `XINFO GROUPS/CONSUMERS`, `XPENDING` |
| **Cache** | Key count, hit rate, last hits. | `SCAN` count (sampled), events |
| **Workers** | One box per pod, appearing and disappearing **as Kubernetes creates and kills them**: `Pending → ContainerCreating → Running → Terminating`. Each box shows its current job, current graph step (`rewrite → search → check → answer`), the node it runs on, and heartbeat age. Desired vs ready replicas for the Deployment. | Kubernetes watch API + heartbeat keys + events |
| **Prompts in flight** | Clicking a worker or job shows the prompt being sent (truncated, full on click), model, tokens in/out, latency, and the response preview. | `llm_call` events |
| **Routing** | Animated dots travelling along the edges for each job: gateway → queue → the worker that claimed it → Qdrant (via the coordinating pod) → OpenRouter → Postgres checkpoint → back to client. Reclaims are drawn as a dot jumping from a dead worker to a live one. | Events (ordered by job) |
| **Qdrant** | Three pod boxes with shard chips (6 shards × 2 replicas), chip colour = `Active / Partial / Dead`, point counts, pod up/down, which node the pod is on. For each search: the coordinating pod the worker hit and that it fanned out to every shard. | `GET /cluster`, `/collections/wikipedia` per pod, `qdrant_search` events |
| **Postgres** | Connection health and latency, checkpoints written per job, last checkpoint per in-flight job (the step a resume would start from). | Read-only SQL on the LangGraph checkpoint tables, `checkpoint_saved` events |
| **OpenRouter** | Calls in flight, model, rolling latency, tokens and estimated spend. | Events |
| **Nodes** (toggle: *logical* vs *physical* view) | Physical view groups every pod inside its Kubernetes node box: kind nodes locally, GCE VMs on GKE. This shows the anti-affinity spread and what happens when a node dies. | Kubernetes API |

Side panels:
- **Chat** (proxies to the gateway): answer, sources, `cache`/`worker` badge, latency.
- **Job trace:** a waterfall per job with spans for queued, claimed by worker X, each graph step, LLM calls, Qdrant search, checkpoints, resume (with the gap where the crash happened), and done.
- **Event log:** filterable by job, pod, or type.
- **Counters:** questions per minute (rolling 60 s), p50/p95 latency, cache hit rate, queue lag, LLM tokens.

#### 5.8.2 Architecture

- **Separate `dashboard` Deployment**, not part of the gateway. It is off the request path: killing it never affects answers, and it can't skew benchmarks. One replica, same app image, different command.
- **Backend** (FastAPI). It keeps an in-memory system model fed by:
  1. **Kubernetes watch** on pods, Deployments, StatefulSets, and nodes in the app namespace (`kubernetes` Python client). A ServiceAccount with a **read-only Role** (`get/list/watch`). Identical RBAC on kind and GKE.
  2. **Redis**: tails stream `events` with `XREAD BLOCK`, and polls queue/consumer-group stats every 1 s.
  3. **Qdrant**: polls each pod's cluster and collection endpoints every 2 s through the headless service, so a dead pod shows as down instead of being hidden by the load-balanced service.
  4. **Postgres**: read-only role, polls checkpoint stats every 2 s.
- The backend pushes a full **snapshot** on connect, then a fresh snapshot every 500 ms plus each event as it happens, over one WebSocket. (Implemented this way instead of deltas: the snapshot is small. Switch to deltas only if it becomes a cost.)
- **Frontend:** one static page, SVG diagram, no build step (vanilla JS, or Preact + htm from a CDN). Layout is computed from the model, so 1 or 10 workers both render cleanly.
- **Replay:** `events` is a Redis stream (`MAXLEN ~ 50000`), so the dashboard can replay a past time window at 1×/4× speed. Useful for recording the demo video and for figures in the report.
- **Chaos controls (optional, off by default):** buttons for "kill this worker", "scale workers to N", "stop qdrant-2". Enabled with `DASHBOARD_CHAOS=true`, which also binds a separate Role with `delete pods` and `patch deployments/statefulsets/scale`. The presenter can still do everything from the terminal. The dashboard reflects terminal actions either way, because it watches Kubernetes, not its own buttons.

#### 5.8.3 Event schema (emitted by gateway and workers)

Every event is one `XADD events MAXLEN ~ 50000 * ...` with fields `{ts, type, job_id, pod, node, step, attempt, data(json)}`. Emission is fire-and-forget: a Redis error while emitting never fails a job.

| Type | Emitted by | `data` |
|---|---|---|
| `job_queued` | gateway | question (truncated), cache key |
| `cache_hit` / `cache_miss` | gateway | latency |
| `job_claimed` | worker | `via: "new" \| "reclaim"`, previous owner if reclaimed, delivery count |
| `job_resumed` | worker | step it resumes from, checkpoint id |
| `step_started` / `step_done` | worker | step name, duration |
| `llm_call` | worker | model, prompt preview (first 500 chars) + full prompt hash, tokens in/out, latency, status |
| `qdrant_search` | worker | coordinating pod, read consistency, top-k titles + scores, latency |
| `checkpoint_saved` | worker | step, checkpoint id, write latency |
| `job_done` / `job_failed` | worker | total latency, attempts, error |
| `worker_started` / `worker_stopping` | worker | on startup / SIGTERM |

To report the *coordinating Qdrant pod*, `search.py` sends each search to one pod picked from the headless service (round-robin) rather than the ClusterIP service, and records which one. Results are unchanged, because any Qdrant node fans the query out to every shard.

As implemented, `llm_started` carries the prompt (capped at 4,000 characters) and `llm_call` carries the response preview, so the dashboard can show a prompt while the call is still in flight. The `events` stream is capped (`MAXLEN ~ 50000`), so this stays bounded.

#### 5.8.4 Dashboard acceptance criteria (each checked on kind, then GKE)

1. `kubectl scale deploy/worker --replicas=5`: two new worker boxes appear within 2 s of pod creation and go from Pending to Running live. Scaling to 1 shows them Terminating, then gone.
2. Force-killing a busy worker: its box turns red and disappears, the job chip moves back to "pending, unclaimed", and within about 10 s a dot jumps to another worker with a `resumed from <step>` badge. The job trace shows the gap.
3. `kubectl scale sts/qdrant --replicas=2`: `qdrant-2` turns red, its shard chips turn `Dead` on that pod while their replicas elsewhere stay `Active`, and searches keep flowing through `qdrant-0/1`.
4. A repeat question animates only client → gateway → cache → client.
5. Clicking any in-flight job shows the live prompt for its current LLM step.
6. Killing the dashboard pod has no effect on answers. When it restarts it rebuilds full state from the snapshot sources within 5 s.
7. 60-question benchmark at 3 workers: the dashboard stays responsive and dashboard CPU stays under 0.5 core.

`POD_NAME` and `NODE_NAME` are injected into all pods with the Downward API.

---

## 6. Non-functional requirements

- **Laptop:** Docker Desktop with **10–12 GB RAM** and 6 CPUs (four kind nodes, Qdrant × 3, workers with torch and gte-small), about 15 GB free disk. arm64 and amd64 images.
- **Image:** multi-stage Python 3.11 slim, CPU-only torch, gte-small baked in at build time (pods start offline). Built multi-arch (`buildx`) so the same tag works on GKE amd64 nodes.
- **Dev loop:** `make dev` builds, pushes to `localhost:5001`, and runs `kubectl rollout restart deploy/worker deploy/gateway`. Target under 60 s. Stretch: Tilt for live reload.
- **Probes:** readiness on workers (Redis + Qdrant reachable, model loaded), on the gateway, and Qdrant's chart defaults.
- **Secrets:** `.env` is git-ignored. `make secrets` runs `kubectl create secret generic app-secrets --from-env-file=.env`.
- **Logging:** JSON lines with `pod`, `job_id`. `kubectl logs -l app=worker -f` is enough locally.
- **Supabase:** free plan pauses after 7 idle days, so `make check-db` pings it. Fallback: `make local-db` runs `postgres:16` as a plain Docker container **outside** kind, on the kind network, preserving the "Postgres is external" topology.

---

## 7. Repository layout

```
.
├── .env.example                 # OPENROUTER_API_KEY, OPENROUTER_MODEL, DATABASE_URL, LLM_MODE, ...
├── Makefile
├── app/
│   ├── Dockerfile
│   ├── config.py  llm.py  search.py  graph.py  worker.py  gateway.py  events.py  loader.py
│   └── dashboard/
│       ├── server.py            # FastAPI + WebSocket; k8s watch, Redis, Qdrant, Postgres collectors
│       ├── model.py             # in-memory system model, snapshot + deltas
│       └── static/              # index.html, diagram.js (SVG layout + animation), trace.js
├── infra/
│   ├── kind/
│   │   ├── kind-config.yaml     # 1 control-plane + 3 workers, registry mirror
│   │   └── registry.sh
│   ├── helm/
│   │   ├── qdrant-values.yaml        # shared: 3 replicas, cluster mode, anti-affinity, resources
│   │   ├── qdrant-values-local.yaml  # storageClass: standard (kind local-path)
│   │   └── qdrant-values-gke.yaml    # storageClass: standard-rwo
│   ├── k8s/
│   │   ├── base/                # redis, worker, gateway, loader-job, bench jobs, kustomization
│   │   └── overlays/
│   │       ├── local/           # image: localhost:5001/wikibot
│   │       └── gke/             # image: us-east1-docker.pkg.dev/comp-6231-project/wikibot/wikibot (K2)
│   └── terraform/               # GKE cluster, Artifact Registry, APIs (see infra/terraform/README.md)
├── scripts/
│   ├── bench_scale.py  consistency_bench.py
│   └── demo_scale.sh  demo_crash.sh  demo_cache.sh  demo_shards.sh  demo_qdrant_failover.sh
└── docs/demo-runbook.md
```

**Overlay rule:** `overlays/local` and `overlays/gke` may change only image references, storage classes, and replica counts. Any other difference gets justified in `docs/demo-runbook.md`.

---

## 8. Demo script

| # | Commands | What the audience sees |
|---|---|---|
| 3 | `make shards` | 6 shards × 2 replicas over `qdrant-0/1/2`, each on a different kind node, counts summing to 224,482. |
| 4 | Ask "Who was Ada Lovelace?" twice. | First: worker card runs rewrite → search → check → answer (real OpenRouter answer, Simple Wikipedia sources). Second: `cache` badge, a few ms. |
| 1 | `make demo-scale` | "1 worker: X q/min, 3 workers: Y q/min". All three worker cards busy in run two. |
| 2 | Ask a new question. When a card shows step `check`: `kubectl delete pod <that-pod> --grace-period=0 --force` | Card disappears. About 10 s later another pod logs `job_resumed from_step=check` and the answer arrives. A replacement pod appears. |
| 5 | `kubectl scale sts/qdrant --replicas=2`, ask a question, `make consistency-bench`, `kubectl scale sts/qdrant --replicas=3` | Answer still arrives, Qdrant panel shows `qdrant-2` down, bench table shows the trade-off, then the pod rejoins and replicas go back to Active. |

---

## 9. Milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | Cluster | `make cluster-up` gives a 4-node kind cluster plus local registry. Qdrant Helm install puts 3 pods on 3 nodes, and the cluster reports 3 peers. |
| M1 | Data | Loader Job loads all 224,482 passages. Vector dim, column name, and normalisation confirmed. Sanity query "Eiffel Tower" returns that article in the top 3. Sizes recorded. |
| M2 | Agent as functions | `rewrite/search/check/answer` work against OpenRouter and stub from a REPL (port-forwarded Qdrant). LangChain-vs-direct-SDK experiment done. |
| M3 | LangGraph + Supabase checkpointer | Graph runs with `PostgresSaver` on Supabase. Kill the process mid-run, then `invoke(None)` resumes. |
| M4 | Queue, workers, gateway, cache | Deployed via the `local` overlay. 3 workers answer in parallel, and the cache works. |
| M5 | Failure handling | Heartbeat, reclaim, dead-letter, SIGTERM handling. Pod-kill and Qdrant scale-down drills pass. |
| M6a | Events + dashboard backend | Event schema (§5.8.3) emitted everywhere. Dashboard service with Kubernetes watch, Redis, Qdrant, and Postgres collectors and RBAC, serving snapshot + deltas. |
| M6b | Live diagram | SVG system diagram, routing animation, prompt inspector, job trace, logical/physical toggle. All §5.8.4 acceptance criteria pass on kind. |
| M6c | Replay + chaos (stretch) | Time-window replay and optional chaos buttons. |
| M7 | Benchmarks + runbook | Bench Jobs, `demo-*` targets, runbook. Full dry run from a clean clone by a teammate who didn't write the code. |
| M8 | GKE handoff check | `kubectl kustomize overlays/gke` renders. The diff against `local` touches only the allowed fields. |

Owners: scaling (M4, bench), fault tolerance (M3, M5), partitioning (M0, M1, `make shards`), caching (M4), replication and consistency (M0 Helm values, M5, consistency bench).

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| Laptop RAM. Four kind nodes, 3 Qdrant, 3 workers with torch. | 10–12 GB to Docker. Qdrant payload on disk. CPU-only torch. Workers scaled to 1 while developing. |
| Qdrant cluster bootstrap on kind (DNS, peer ids after restart). | Use the official chart unchanged. Pin the version. Test scale-down/up in M0, before any app code. |
| Dataset quirks: Simple English only, no title/url fields, float64 vectors, column name unverified for gte. | Loader parses `body`, builds the URL, casts to float32, validates the dimension, and keeps the column name configurable. Brief and slides say "Simple English Wikipedia". |
| OpenRouter model latency, availability, or rate-limit changes. | Model is an env var. Retries with backoff. Stub mode for benchmarks. Credit limit on the key. |
| Supabase pause or latency from laptop. | `make check-db`. Fallback external Postgres container with the same DSN shape. |
| A long LLM call looks like a dead worker and gets stolen. | Heartbeat thread independent of the LLM call (every 2 s vs 10 s idle threshold). |
| Local and GKE configs drift. | Kustomize base + thin overlays. M8 diff check. |
| Dashboard becomes a load or failure source. | Separate Deployment, fire-and-forget events, capped stream, throttled deltas, acceptance criterion 6/7. |
| Diagram becomes the project's biggest time sink. | Build order: the data model and a plain SVG first (M6a/b), animation polish last. Replay and chaos are stretch. |
| GKE RBAC differs from kind. | Namespaced Role only, no ClusterRole except read-only `nodes` for the physical view. Tested in M8. |

---

## 11. Open questions

1. **OpenRouter model:** which one exactly? Decide in M2 on cost, latency, and answer quality over about 20 test questions.
2. **Supabase from day one, or the local external Postgres during development?** Recommendation: Supabase from M3, so connection issues surface early, as the brief suggests.
3. **Brief update:** the brief says Vertex AI Gemini and "English Wikipedia". Both change: OpenRouter, and Simple English Wikipedia. Update the brief and diagrams.
4. **Feature owners:** still blank in the brief.
