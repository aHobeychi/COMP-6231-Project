# WikiBot from the inside: a tutorial

This tutorial walks through everything built so far, one concept at a time.
Each chapter has three parts:

- **The idea**: the distributed-systems concept, independent of our code.
- **How we do it**: where it lives in the repo and what the code does.
- **Check yourself**: a few questions. If you can answer them without looking, you understand the chapter.

Read it in order the first time; later chapters build on earlier ones. File
paths are relative to the project root.

> Status: the code is written but has not been run yet. Where a detail is still
> an assumption, the tutorial says so.

---

## Contents

1. [The big picture](#1-the-big-picture)
2. [Life of one question](#2-life-of-one-question)
3. [Kubernetes in 15 minutes](#3-kubernetes-in-15-minutes)
4. [Embeddings and vector search](#4-embeddings-and-vector-search)
5. [Sharding and replication in Qdrant](#5-sharding-and-replication-in-qdrant)
6. [Consistency: what "correct" means with replicas](#6-consistency-what-correct-means-with-replicas)
7. [The work queue: Redis Streams](#7-the-work-queue-redis-streams)
8. [Fault tolerance: heartbeats, re-claiming, dead letters](#8-fault-tolerance-heartbeats-re-claiming-dead-letters)
9. [The agent: LangGraph and checkpoints](#9-the-agent-langgraph-and-checkpoints)
10. [Caching](#10-caching)
11. [Horizontal scaling](#11-horizontal-scaling)
12. [Observability: the dashboard](#12-observability-the-dashboard)
13. [Local vs cloud: why kind](#13-local-vs-cloud-why-kind)
14. [Secrets and configuration](#14-secrets-and-configuration)
15. [Where to go next](#15-where-to-go-next)
16. [Glossary](#glossary)

---

## 1. The big picture

### The idea

WikiBot is a chatbot that answers questions from Simple English Wikipedia. A
single Python script could do that. The point of the project is to build it as
a **distributed system** and show five properties the brief asks for:

| # | Feature | One-line meaning |
|---|---|---|
| 1 | Horizontal scaling | Add more machines/processes, get more throughput |
| 2 | Fault tolerance | Kill a process mid-work; the work still finishes |
| 3 | Data partitioning | The dataset is split across nodes (sharding) |
| 4 | Distributed caching | Repeated questions are answered from a shared cache |
| 5 | Replication and consistency | Each piece of data lives on more than one node, and we measure the trade-offs |

### The components

```
                          ┌──────────── Kubernetes cluster (kind locally, GKE in cloud) ───────────┐
 browser ──► dashboard ───┤                                                                         │
    │                     │   gateway ──XADD──► Redis ◄──XREADGROUP── worker × N                    │
    └──── /ask ──────────►│   (FastAPI)        │ jobs stream            │  (LangGraph agent)        │
                          │                    │ answer cache           │                           │
                          │                    │ events stream          ├──search──► Qdrant × 3     │
                          │                    │                        │            (6 shards,     │
                          │                    │                        │             2 copies each)│
                          └────────────────────┼────────────────────────┼───────────────────────────┘
                                               │                        ├──LLM call──► OpenRouter (DeepSeek)
                                               │                        └──checkpoints──► Postgres (Supabase)
```

| Component | What it is | Why it exists | Code |
|---|---|---|---|
| **Gateway** | Small HTTP API (FastAPI) | Entry point. Checks the cache, otherwise puts the question on the queue | `app/wikibot/gateway.py` |
| **Redis** | In-memory data store | Holds the job queue, the answer cache, results, heartbeats, and the event log | `infra/k8s/base/redis.yaml` |
| **Workers** | Python processes, one per pod | Take a job, run the agent, write the answer | `app/wikibot/worker.py`, `graph.py` |
| **Qdrant** | Vector database, 3 pods | Stores 224,482 Wikipedia passages as vectors, sharded and replicated | `infra/helm/qdrant-values*.yaml` |
| **Postgres** | Relational database (Supabase, outside the cluster) | Stores the agent's checkpoints so a crashed job can resume | `app/wikibot/checkpoint.py` |
| **OpenRouter** | LLM API (outside the cluster) | Rewrites queries and writes the final answer | `app/wikibot/llm.py` |
| **Dashboard** | Web app | Draws the whole system live | `app/wikibot/dashboard/` |
| **Loader** | One-off Kubernetes Job | Downloads the dataset and fills Qdrant | `app/wikibot/loader.py` |
| **Toolbox** | Idle pod with our image | Somewhere inside the cluster to run benchmarks and checks | `infra/k8s/base/toolbox.yaml` |

A key design choice: **the gateway and the workers never talk to each other
directly.** They only share Redis. That decoupling is what makes scaling and
fault tolerance easy, and it is the main idea of chapters 7, 8 and 11.

### Check yourself

- Which component would you scale if questions start piling up? Which one if searches get slow?
- Why is Postgres outside the cluster while Redis is inside?

---

## 2. Life of one question

Before diving into concepts, follow one question end to end. Every later
chapter zooms in on one of these steps.

**"Who was Ada Lovelace?"**

1. **Browser → gateway.** The dashboard's chat box sends `POST /api/ask`. The
   dashboard forwards it to the gateway's `POST /ask`.
2. **Cache check.** The gateway normalises the question (`lowercase`, collapse
   spaces, strip trailing `?!.`), hashes it with SHA-256, and looks up
   `cache:{hash}` in Redis. *Miss* the first time.
3. **Enqueue.** The gateway generates a `job_id` and appends the job to the
   Redis stream `jobs` with `XADD`. It returns `{"job_id": ..., "status": "queued"}`
   immediately. The browser then waits on `GET /jobs/{id}/wait`.
4. **A worker claims it.** Some worker blocked on `XREADGROUP` receives the job.
   Redis now records that *this* worker owns it (the "pending entries list").
5. **Heartbeat starts.** Every 2 s the worker tells Redis "still working on it".
6. **The agent runs** (LangGraph):
   - `rewrite`: the LLM turns the question into a search query, e.g. `Ada Lovelace`.
   - `search`: the query is embedded into a 384-number vector and sent to one
     Qdrant pod, which asks all 6 shards and merges the top 5 passages.
   - `check`: is the best score at least 0.80? If not, go back to `rewrite`
     with a broader query (at most 2 attempts in total).
   - `answer`: the LLM writes an answer citing passages `[1]`, `[2]`…
   After **every** step, the agent's state is saved to Postgres (a checkpoint).
7. **Finish.** The worker writes `result:{job_id}` and `cache:{hash}` to Redis,
   *then* acknowledges the job (`XACK`) and deletes it (`XDEL`).
8. **Reply.** The gateway's long-poll sees the result and returns it to the browser.
9. **Ask again.** Step 2 is now a *hit*: the answer comes back in a few
   milliseconds without touching a worker.

Throughout, every component writes small **events** (`job_queued`,
`step_started`, `qdrant_search`, `llm_call`, …) to the Redis stream `events`.
The dashboard reads that stream to animate the diagram.

### Check yourself

- At which step does the browser stop waiting for a worker on a cache hit?
- Why does the gateway return `queued` immediately instead of waiting for the answer itself?

---

## 3. Kubernetes in 15 minutes

### The idea

Kubernetes (k8s) runs containers across several machines and keeps them in the
state you declare. You never say "start a process on machine 2". You say
"I want 3 copies of this container running" and Kubernetes makes it so, and
keeps it so when things die.

The objects we use:

| Object | What it is | Our examples |
|---|---|---|
| **Node** | A machine (VM, or a Docker container in kind) | `wikibot-worker`, `wikibot-worker2`, `wikibot-worker3` |
| **Pod** | One or more containers scheduled together on a node; has its own IP | `worker-7d9f…-abcde`, `qdrant-0` |
| **Deployment** | "Keep N identical, interchangeable pods running" | `worker` (3 replicas), `gateway`, `redis`, `dashboard`, `toolbox` |
| **StatefulSet** | Like a Deployment, but each pod has a stable name and its own disk | `qdrant` → `qdrant-0`, `qdrant-1`, `qdrant-2` |
| **Service** | A stable name and IP that load-balances to matching pods | `gateway`, `redis`, `dashboard` |
| **Headless Service** | A Service with no load balancing: DNS returns each pod's own address | `qdrant-headless` |
| **PersistentVolumeClaim (PVC)** | "I need X GB of disk" that survives pod restarts | Qdrant's data, the dataset cache |
| **ConfigMap / Secret** | Configuration as key-value pairs, injected as env vars | `app-config`, `app-secrets` |
| **Job** | Run a pod to completion once | `loader` |
| **ServiceAccount + Role** | Identity and permissions for a pod to call the Kubernetes API | the dashboard's read-only access |

#### Deployment vs StatefulSet: the most important distinction here

Workers are **stateless**: any worker can do any job, and if one dies a new one
with a random name replaces it. That is a Deployment.

Qdrant pods are **stateful**: `qdrant-1` holds specific shards on its disk. If
it restarts, it must come back *as `qdrant-1` with the same disk*, or the data
is gone. That is a StatefulSet. Its pods get stable DNS names like
`qdrant-1.qdrant-headless`, which our code uses directly
(`QDRANT_HOSTS` in `infra/k8s/base/configmap.yaml`).

#### Scheduling across nodes: anti-affinity

Replication is only useful if copies sit on *different machines*. Qdrant's Helm
values (`infra/helm/qdrant-values.yaml`) use **required pod anti-affinity**:
"never put two Qdrant pods on the same node". With 3 nodes and 3 Qdrant pods,
each node gets exactly one.

#### Readiness

A pod being "Running" does not mean it is ready to work. Workers need to load
the embedding model and connect to Postgres first. Each worker creates
`/tmp/ready` when it is done, and its **readiness probe** checks for that file
(`infra/k8s/base/worker.yaml`). Until then, Kubernetes reports it as not ready.

#### The Downward API

A worker needs to know its own pod name and which node it runs on, to label its
events for the dashboard. Kubernetes injects these as env vars `POD_NAME` and
`NODE_NAME` through the Downward API (see `worker.yaml`).

#### Kustomize: one set of manifests, two environments

`infra/k8s/base/` holds every manifest. `infra/k8s/overlays/local` and
`overlays/gke` are thin layers on top that change **only the image name**
(`localhost:5001/wikibot` vs Artifact Registry; the Makefile sets the tag to
the short git SHA at deploy time). The one exception is the chaos component
(dashboard kill mode), which only the local overlay includes. Same YAML everywhere is what makes the
local demo "cloud-faithful". Try:

```bash
kubectl kustomize infra/k8s/overlays/local | less
diff <(kubectl kustomize infra/k8s/overlays/local) <(kubectl kustomize infra/k8s/overlays/gke)
```

#### Helm

Helm installs pre-packaged apps ("charts"). We use the **official Qdrant chart**
rather than writing Qdrant's StatefulSet by hand. Our values files set 3
replicas, cluster mode, anti-affinity and the storage class.

### Check yourself

- Why would running workers as a StatefulSet be the wrong choice?
- What happens to Qdrant replication if anti-affinity is removed and two Qdrant pods land on the same node, which then dies?
- What are the only differences between the local and GKE overlays?

---

## 4. Embeddings and vector search

### The idea

An **embedding model** turns text into a list of numbers (a vector) such that
texts with similar meaning get vectors pointing in similar directions. We use
**gte-small**, which outputs **384 numbers** per text.

**Cosine similarity** measures how close two directions are: 1.0 = same
direction, 0 = unrelated. Searching means: embed the question, then find the
stored vectors with the highest cosine similarity. That is "semantic search":
"Who invented the light bulb?" finds the Thomas Edison passage even if the
words don't match exactly.

A **vector database** (Qdrant) does this search fast over hundreds of thousands
of vectors using an index (HNSW, a graph that lets it skip most vectors), so it
doesn't compare against every one.

### The crucial rule: same model on both sides

The stored passages and the query **must** be embedded by the same model, or
the numbers mean different things. We did not embed Wikipedia ourselves:
the dataset `Supabase/wikipedia-en-embeddings` (file `wiki_gte.ndjson.gz`, 935 MB,
224,482 passages) already has gte-small vectors. So the worker embeds the
**question** with gte-small too (`app/wikibot/embed.py`). The model is baked
into the Docker image so pods never download it at runtime.

### How we do it

- `app/wikibot/loader.py` reads the file line by line. Each row has `id`, `body`
  (`"Title: … Content: …"`) and `embedding`. It splits title from content,
  builds the Wikipedia URL, and upserts batches of 256 points, 4 batches in
  parallel.
- Point ids are `uuid5(namespace, row id)`: **deterministic**. Running the
  loader twice overwrites the same points instead of creating duplicates. That
  property is called **idempotency** and appears all over this project.
- `app/wikibot/search.py` embeds the query and calls `query_points(limit=5)`.

**Still to verify on first run:** the vector column really is called
`embedding`, has 384 dimensions, and whether vectors are already normalised.
The loader logs these for the first 3 rows.

### Check yourself

- What would happen to search quality if we embedded questions with a different model than the dataset used?
- Why do deterministic point ids make the loader safe to rerun?

---

## 5. Sharding and replication in Qdrant

### The idea

**Sharding (partitioning)** splits the data into pieces so no single node
holds or searches all of it. **Replication** keeps more than one copy of each
piece on different nodes so losing a node loses no data.

Our collection `wikipedia` is configured as:

```
shard_number       = 6   → data split into 6 shards (~37k passages each)
replication_factor = 2   → each shard stored on 2 different pods
pods               = 3   → 6 × 2 = 12 shard replicas, 4 per pod
```

A possible placement:

```
qdrant-0 (node A): shard 0, 1, 3, 4
qdrant-1 (node B): shard 1, 2, 4, 5
qdrant-2 (node C): shard 0, 2, 3, 5
```

Every shard has a copy on 2 of the 3 nodes, so **any single node can fail and
all data is still reachable**. Run `make shards` to see the real table
(`app/wikibot/tools/shards.py`).

Why 6 shards and not 3? More shards than nodes lets Qdrant rebalance more
evenly, and gives room to grow to 6 nodes later without resharding.

### How a search crosses shards: scatter-gather

Each search goes to **one** Qdrant pod, the **coordinator**. The coordinator
sends the query to one replica of each of the 6 shards ("scatter"), gets the
top 5 from each, and merges them into the global top 5 ("gather").

In `search.py`, *we* choose the coordinator, round-robin across
`qdrant-0/1/2`. We could just use a load-balanced Service, but choosing
explicitly means we know which pod coordinated, and the dashboard can draw it.
If the chosen pod is down, we **fail over** to the next one in the list and
record that in the event (`failed_over`).

### Raft: how the 3 pods agree

Qdrant runs a consensus protocol called **Raft** among its peers for
*cluster metadata*: which collections exist, which shard lives where, which
replicas are healthy. Raft needs a majority (2 of 3) to make changes. Note that
the *data* (vectors) is not written through Raft; it is replicated directly
between shard replicas. That distinction matters in chapter 6.

### Check yourself

- With 3 pods and `replication_factor=2`, can the cluster survive 2 pods down? Why not?
- What is the coordinator's job in a search?
- Why can we keep reading data with one pod down, but maybe not create a new collection?

---

## 6. Consistency: what "correct" means with replicas

### The idea

Once data has two copies, they can briefly disagree: a write reached replica A
but not yet replica B. **Consistency** settings decide how many replicas must
agree before an operation counts as done. The trade-off is always the same:
**stronger consistency = slower and less available; weaker = faster but may
return stale data.** (This is the practical face of the CAP theorem.)

Qdrant gives us three knobs:

| Knob | Applies to | Options | Meaning |
|---|---|---|---|
| `write_consistency_factor` | writes, set per collection | 1 or 2 here | How many replicas must confirm a write before it succeeds |
| `ordering` | writes, per request | `weak`, `medium`, `strong` | How strictly concurrent writes to the same point are ordered across replicas |
| `read consistency` | reads, per request | `1`, `majority`, `all` | How many replicas to ask and compare on a read |

We use `write_consistency_factor=1` (writes succeed if 1 replica confirms) and
read consistency `1` by default (`READ_CONSISTENCY` in config) because the
dataset is loaded once and then only read. Fast and available is right here.

### Measuring instead of guessing

`app/wikibot/tools/consistency_bench.py` creates a scratch collection and runs
every combination of read consistency × write settings, recording latency and
errors. The demo (runbook §5):

1. Run it with all 3 pods up.
2. `make qdrant-down` (scales Qdrant to 2 pods; `qdrant-2`'s disk is kept).
3. Run it again.
4. Compare: which settings got slower, which started failing?

**Prediction to test:** with one node down, every shard still has at least one
live replica, so `consistency=1` reads keep working. `all` needs every replica
of a shard, so reads touching shards that had a copy on `qdrant-2` should fail.
The runbook says to report what the tables actually show, not this prediction.

### Check yourself

- Why is `write_consistency_factor=1` a reasonable choice for a read-mostly dataset?
- With `qdrant-2` down, why might `majority` still work for some shards and not others? (Hint: majority of 2 replicas is 2.)

---

## 7. The work queue: Redis Streams

### The idea

A **work queue** decouples "who asks" from "who does the work". Producers add
jobs; a pool of consumers takes them. Producers don't need to know how many
consumers exist or whether they're alive.

The hard part is making sure **each job is processed by exactly one consumer
at a time, and never lost**, even if a consumer dies holding it. Redis Streams
solve this with **consumer groups**.

### Redis Streams vocabulary

- **Stream** (`jobs`): an append-only log. Each entry has an id like
  `1731500000000-0` and a set of fields.
- `XADD jobs * job_id … question …`: append an entry (the gateway does this).
- **Consumer group** (`workers`): a cursor shared by many consumers. Each new
  entry is delivered to **only one** consumer in the group.
- **Consumer**: a named member of the group. We use the pod name, so each pod
  is one consumer.
- `XREADGROUP GROUP workers <me> COUNT 1 BLOCK 5000 STREAMS jobs >`: "give me
  one new entry nobody in the group has received yet; wait up to 5 s".
- **Pending Entries List (PEL)**: once delivered, an entry sits in the PEL,
  recording *which consumer owns it*, *how long since it was last touched*
  (idle time) and *how many times it was delivered*.
- `XACK`: "I'm done", removes the entry from the PEL.
- `XPENDING`: inspect the PEL (we filter by idle time to find stuck jobs).
- `XCLAIM`: transfer ownership of a pending entry to me.

```
gateway ──XADD──► [ jobs stream ] ──XREADGROUP──► worker-a   (PEL: job 17 → worker-a, idle 1.2s, delivered 1)
                                  ──XREADGROUP──► worker-b   (PEL: job 18 → worker-b, idle 0.4s, delivered 1)
                                  ──XREADGROUP──► worker-c   (waiting…)
```

### Why not just a list (LPUSH/BRPOP)?

With a plain list, `BRPOP` removes the job the instant a worker takes it. If
that worker crashes, the job is gone. With streams, the job stays in the PEL
until it is explicitly acknowledged, so a dead worker's jobs are still visible
and can be taken over. That is the foundation for chapter 8.

### Check yourself

- What does `>` mean in `XREADGROUP … STREAMS jobs >`?
- After `XREADGROUP` but before `XACK`, where does the job "live"?
- Why do we use the pod name as the consumer name?

---

## 8. Fault tolerance: heartbeats, re-claiming, dead letters

### The idea

Distributed systems can't tell a **dead** process from a **slow** one. The
standard answer is a **lease**: you own a job only as long as you keep renewing
your claim. Stop renewing (because you crashed) and, after a timeout, someone
else may take it.

### Our protocol (`app/wikibot/worker.py`)

**1. Heartbeat: renewing the lease.** While a worker runs a job, a background
thread every 2 s calls:

```python
r.xclaim(JOBS, GROUP, me, min_idle_time=0, message_ids=[msg_id], justid=True)
```

Claiming your own job resets its idle time to 0. `JUSTID` means "don't count
this as a new delivery". It also sets a key `worker:{pod}` with a 5 s TTL, which
the dashboard uses to show who's alive.

**2. Re-claiming: taking over a dead worker's job.** Before reading new work,
every worker runs `_reclaim()`:

```python
stale = r.xpending_range(JOBS, GROUP, "-", "+", count=5, idle=10_000)  # idle > 10 s
r.xclaim(JOBS, GROUP, me, min_idle_time=10_000, message_ids=[...])
```

If a job hasn't been heartbeated for 10 s, its owner is presumed dead. `XCLAIM`
with `min_idle_time` is **atomic**: if two workers race, only one wins, because
the winner's claim resets the idle time and the loser's condition no longer holds.

**Timing:** heartbeat every 2 s, timeout 10 s. A live worker would need to miss
~5 heartbeats in a row to lose its job. A dead worker's job is picked up 10–15 s
after death.

**3. Resume, don't restart.** The new owner doesn't start the job from scratch.
It loads the job's last checkpoint from Postgres and continues from the next
step (chapter 9).

**4. Order of the final writes.** In `_finish()`:

```
1. write result:{job_id} and cache:{hash}   ← durable output first
2. XACK                                     ← then "I'm done"
3. XDEL                                     ← then tidy up
```

If the worker dies between 1 and 2, the job gets re-claimed. The new owner sees
the checkpoint says the graph already finished and just re-writes the same
result. Writing the result twice is harmless because it is **idempotent** (same
key, same value). The reverse order would be dangerous: ack first, crash, and
the job is acknowledged but has no result. Lost forever.

This gives **at-least-once** processing with idempotent effects, which in
practice behaves like exactly-once. True exactly-once delivery is impossible
in general; this pattern is how real systems get close.

**5. Dead letters: poison messages.** Some jobs crash every worker that touches
them (a bug triggered by one specific input). Without a limit they would be
re-claimed forever. Each delivery increments the PEL's counter; after more than
3 deliveries, the job moves to the stream `jobs:dead`, gets a `failed` result,
and is acked.

**6. Graceful shutdown.** On `SIGTERM` (Kubernetes is stopping the pod), the
worker deletes its heartbeat key and exits *without* acking. The job is simply
re-claimed by someone else.

**7. Errors.** If a job raises an exception, the worker logs it and does not ack.
The job goes idle and is re-claimed, which counts as another delivery towards
the dead-letter limit.

### The crash demo

`make kill-worker` force-kills the busiest worker (`scripts/kill_worker.sh`).
On the dashboard: the worker box turns red, the job goes idle in Redis, after
~10 s another worker re-claims it, resumes at the right step, and the answer
arrives with a `resumed after crash` badge. Meanwhile Kubernetes starts a
replacement pod because the Deployment wants 3.

Two independent recovery mechanisms are at work: **Kubernetes** replaces the
*process*, and **our protocol** rescues the *work*. They don't depend on each
other.

### Check yourself

- Why `JUSTID` on the heartbeat claim? What would go wrong without it?
- Walk through: worker dies after writing the result but before `XACK`. What does the next owner do?
- Why is 10 s a better timeout than 1 s? Than 5 minutes?

---

## 9. The agent: LangGraph and checkpoints

### The idea

An **agent** here is a small state machine where some steps call an LLM.
**LangGraph** describes it as a graph of nodes that read and update a shared
**state**. Its key feature for us: a **checkpointer** saves the state after
every node, so execution can stop anywhere and resume later, even on a
different machine.

### Our graph (`app/wikibot/graph.py`)

```
START → rewrite → search → check ──sufficient or attempts ≥ 2──► answer → END
           ▲                  │
           └──── not good ────┘
```

| Node | Does | LLM? |
|---|---|---|
| `rewrite` | Turns the question into a search query. On a retry, asks for a broader query and shows what was found | yes |
| `search` | Embeds the query, searches Qdrant, returns top 5 passages | no |
| `check` | `sufficient = best score ≥ 0.80` | no |
| `answer` | Writes the answer from the passages, citing `[1]`, `[2]` | yes |

The state (`State` TypedDict) holds `question`, `query`, `attempts`,
`passages`, `sufficient`, `answer`, `sources`.

### Checkpointing and resuming

- `checkpoint.py` creates a `PostgresSaver` (tables are created once, under a
  Postgres advisory lock so two workers starting at once don't collide).
- The worker runs the graph with `thread_id = job_id`. Every checkpoint for
  this job is stored under that id, **so any worker can find it**.
- `durability="sync"` means each checkpoint is written to Postgres **before**
  the next node starts. Without it, a crash could lose the last step's checkpoint.
- In `_run_graph()`, before running, the worker calls `graph.get_state(...)`:
  - `snap.next` is non-empty → there's unfinished work → **resume** with
    `stream(None, ...)` (passing `None` means "continue from the checkpoint").
  - the state has an `answer` → the graph finished, only the ack was missing →
    reuse it.
  - neither → fresh job, start with the question.

### Rule: nodes must be safe to re-run

A crash can happen *in the middle* of a node. On resume, that node runs again
from its start. So nodes must not have side effects that break if done twice.
Ours only compute and return state (and emit dashboard events). All durable
effects (result, cache, ack) happen in the worker after the graph is done.

A re-run `rewrite` or `answer` does mean paying for that LLM call twice. That's
an accepted cost: at most one step is lost per crash, not the whole job.

### LLM calls (`app/wikibot/llm.py`)

All LLM calls go through one function, `complete()`, which uses the OpenAI
Python SDK pointed at OpenRouter (`https://openrouter.ai/api/v1`) with model
`deepseek/deepseek-chat` by default. It records tokens and cost per call
(`llm_call` event).

**Stub mode** (`LLM_MODE=stub`) replaces the LLM with a fake that waits 3 s and
returns canned text. It is used for benchmarks and the crash demo: it is free,
predictable, and the 3 s delay gives time to kill a worker mid-step.
Switch with `make llm-mode MODE=stub|openrouter`.

### Why Supabase needs the "session" pooler

Supabase offers two connection poolers. The **transaction** pooler (port 6543)
can hand each statement to a different backend connection, which breaks
prepared statements and session state. The **session** pooler (port 5432)
keeps one backend per client connection. The checkpointer also sets
`prepare_threshold=0` (no server-side prepared statements) and `autocommit`.

### Check yourself

- Why is `thread_id = job_id` the thing that makes cross-worker resume possible?
- If a worker dies during `answer`, which steps run again on the new worker?
- Why must no node write to the cache directly?

---

## 10. Caching

### The idea

A cache stores answers to expensive computations so repeated requests are
cheap. A **distributed** cache is shared by all instances: an answer computed
by worker A serves a request that arrives at any gateway replica.

### How we do it

- **Key:** `cache:{sha256(normalize(question))[:32]}`. Normalising
  (lowercase, collapse spaces, strip trailing `?!.`) makes "Who was Ada
  Lovelace?" and "who was ada lovelace" the same key. It is deliberately
  simple: "Ada Lovelace, who was she" is a different key.
- **Write:** the worker writes the cache entry at the end of a job, in the same
  Redis pipeline as the result.
- **Read:** the gateway checks before enqueuing. A hit returns in milliseconds
  with `"source": "cache"`.
- **Expiry (TTL):** cache entries live 24 h, results 1 h. Expiry is the simplest
  **invalidation** strategy: stale answers eventually disappear.
- **Bypass:** `no_cache: true` (the "bypass cache" checkbox) skips the lookup,
  useful for demos.
- `make cache-clear` empties it.

This is the **cache-aside** pattern: the application checks the cache, and on a
miss computes the value and fills the cache. The cache itself knows nothing about
how answers are made.

### Check yourself

- Two users ask the same new question at the same time. How many jobs run? (Hint: the cache is filled only at the end.) Is that a problem?
- What's a downside of a 24 h TTL for a chatbot over a dataset that never changes? Over one that does?

---

## 11. Horizontal scaling

### The idea

**Vertical scaling** = a bigger machine. **Horizontal scaling** = more
machines/processes. Horizontal scaling only works if the work can be split and
the processes don't need to coordinate much.

### Why our design scales horizontally

- Workers are **stateless**: everything they need is in Redis, Postgres and
  Qdrant. Any worker can do any job.
- The queue does load balancing for free: idle workers block on `XREADGROUP`,
  and Redis hands the next job to one of them.
- Adding a worker = `make scale-workers N=5`. No configuration change: the new
  pod joins the consumer group under its own name.

### Measuring it (`make demo-scale`)

`scripts/demo_scale.sh` switches to stub LLM mode (so results reflect our
system, not OpenRouter's speed), then runs the benchmark
(`app/wikibot/tools/bench_scale.py`: 60 questions, 20 at a time) with 1 worker
and then with 3, and prints throughput and latency side by side. It restores
the previous LLM mode at the end.

Expect close to 3× throughput, but not exactly. The bottleneck moves: the
benchmark's own concurrency, Qdrant, and Redis eventually limit it. That's
**Amdahl's law** in practice: the parts that don't scale cap the speed-up.
Report what you measure, including where it stops scaling.

### Check yourself

- Why does the benchmark use the stub LLM?
- If you scale workers to 20, what becomes the bottleneck first, in your guess? How would you check?

---

## 12. Observability: the dashboard

### The idea

**Observability** is being able to tell what a running system is doing from the
outside. Distributed systems are hard to debug because one request touches many
processes. The usual tools are logs, metrics and **traces** (following one
request across services). Our dashboard is a hand-built, visual version of tracing.

### Three data sources

`app/wikibot/dashboard/server.py` (FastAPI) collects from:

1. **The Kubernetes API** (watch): pods appearing, their phase
   (Pending → ContainerCreating → Running), node, restarts. The dashboard's
   ServiceAccount has **read-only** permission to pods, deployments, statefulsets and nodes, nothing more
   (`infra/k8s/base/dashboard.yaml`).
2. **The Redis `events` stream**: every component emits events with
   `job_id`, `pod`, `node`, `step`, `ts`. Capped at ~50,000 entries (`MAXLEN`),
   so it can't grow forever.
3. **Polling**: queue length and PEL from Redis, cluster and shard state from
   each Qdrant pod (`/cluster`, collection info), checkpoint counts from Postgres.

`model.py` folds these into one in-memory picture (`SystemModel`). Every 500 ms
the server pushes a full snapshot to the browser over a **WebSocket**, plus
each event as it arrives so animations are instant.

### The frontend (`static/`)

Vanilla JavaScript drawing SVG:

- **Logical view:** components by role (gateway, Redis, workers, Qdrant, external services). Dots fly along the arrows as events happen.
- **Physical view:** the same pods grouped by the node they run on. Shows anti-affinity working.
- **Jobs tab:** a waterfall per job (each step as a bar, coloured by worker; a crash shows as a red span).
- **Prompt inspector:** the exact prompt sent to the LLM (from the `llm_started` event, capped at 4000 characters) and the response.

### Why events and not just logs?

Logs are text, per pod. Events are structured and all go to one shared stream,
so one consumer (the dashboard) can see the whole system in order. The same
idea scaled up is a tool like OpenTelemetry.

### Check yourself

- Why does the dashboard need the Kubernetes API at all, if workers already emit events? (Hint: what about a pod that's Pending, or one killed with SIGKILL?)
- Why cap the events stream with `MAXLEN`?

---

## 13. Local vs cloud: why kind

### The idea

The final project deploys to Google Kubernetes Engine (GKE). Developing directly
on GKE is slow and costs money. **kind** ("Kubernetes in Docker") runs a real
Kubernetes cluster where each "node" is a Docker container on your laptop.

### What matches and what doesn't

| | Local (kind) | Cloud (GKE) |
|---|---|---|
| Nodes | 1 control plane + 3 workers (Docker containers) | 3 × e2-standard-2 VMs |
| Images | local registry `localhost:5001` | Artifact Registry |
| Disks | `standard` storage class (local path) | `standard-rwo` (persistent disk) |
| Manifests | `overlays/local` | `overlays/gke` (image refs differ; chaos component is local only) |
| Qdrant | same Helm chart, same values | same |
| Postgres, OpenRouter, Hugging Face | same external services | same |

What kind does **not** reproduce: real network latency between machines, a node
actually losing power, cloud load balancers, and autoscaling of nodes. The
"node failures" in the demo are pod kills and scale-downs.

### The local registry

Pods pull images from a registry. `infra/kind/cluster-up.sh` starts a registry
container on `localhost:5001` and tells each kind node's container runtime
(containerd) how to reach it. `make build` builds the image and pushes it
there. On GKE, `make cloud-deploy` builds a `linux/amd64` image and pushes it
to Artifact Registry, since GKE VMs are amd64 and your Mac is arm64.
(`make build-multiarch` builds both architectures, but emulating amd64 for
both is slow.)

### Check yourself

- Name one failure the local setup cannot really demonstrate.
- Why does the cloud image need to be built for a different architecture than the local one?

---

## 14. Secrets and configuration

### The idea

Configuration (hostnames, timeouts) and secrets (API keys, database passwords)
should live **outside** the code and image, so the same image runs everywhere
and secrets never end up in git.

### How we do it

- **Config** in env vars, read in one place: `app/wikibot/config.py`. The
  non-secret values for the cluster are in the ConfigMap
  (`infra/k8s/base/configmap.yaml`).
- **Secrets** in `.env` (git-ignored, see `.gitignore`). `make secrets` turns
  `.env` into a Kubernetes Secret `app-secrets`. Pods receive it as env vars.
- `.env.example` is the committed template, with no real values.

Kubernetes Secrets are only base64-encoded, not encrypted, by default. Anyone
with read access to Secrets in the namespace can read them. That's fine on a
laptop cluster. On GKE you'd restrict access, or use Google Secret Manager.

### Check yourself

- Why is the dashboard's Role not allowed to read Secrets?
- What would you have to change to rotate the OpenRouter key?

---

## 15. Where to go next

### Reading the code, in a good order

1. `app/wikibot/config.py`: every setting in one place.
2. `app/wikibot/gateway.py`: short; the request path.
3. `app/wikibot/jobqueue.py` then `worker.py`: the heart of chapters 7–8.
4. `app/wikibot/graph.py`, `search.py`, `llm.py`: chapter 9.
5. `app/wikibot/loader.py`: chapter 4.
6. `infra/k8s/base/*.yaml`: chapter 3 in practice.
7. `app/wikibot/dashboard/`: chapter 12.

### Hands-on, once the cluster runs

```bash
# Watch the queue internals while asking questions
kubectl -n wikibot exec deploy/redis -- redis-cli XINFO GROUPS jobs
kubectl -n wikibot exec deploy/redis -- redis-cli XPENDING jobs workers
kubectl -n wikibot exec deploy/redis -- redis-cli XRANGE events - + COUNT 5

# See where every pod landed
make status

# Ask Qdrant directly about its cluster
kubectl -n wikibot port-forward pod/qdrant-0 6333:6333 &
curl -s localhost:6333/cluster | python -m json.tool
curl -s localhost:6333/collections/wikipedia/cluster | python -m json.tool
```

### Experiments that teach the most

1. **Break the lease timing.** Set `RECLAIM_IDLE_MS=3000` and `STUB_DELAY_SECONDS=6`, but stop the heartbeat thread. Watch two workers process the same job. That's why the heartbeat exists.
2. **Ack before writing.** Temporarily swap the order in `_finish()` and kill a worker at the right moment. The job vanishes without an answer.
3. **Take down 2 Qdrant pods.** Predict which searches fail, then check.
4. **Scale to 6 workers** on 3 nodes and find where throughput stops growing.

### Concepts to read about

- *Designing Data-Intensive Applications* (Kleppmann): ch. 5 (replication), 6 (partitioning), 9 (consistency and consensus), 11 (stream processing).
- The Raft paper, "In Search of an Understandable Consensus Algorithm", and the visualisation at raft.github.io.
- Redis docs: "Introduction to Redis Streams", especially the consumer group and "recovering from permanent failures" sections.
- Qdrant docs: "Distributed deployment" (sharding, replication, consistency).
- LangGraph docs: "Persistence" and "Durable execution".

---

## Glossary

| Term | Meaning |
|---|---|
| **Ack** | Acknowledge: tell the queue a job is done (`XACK`) |
| **At-least-once** | Every job is processed one or more times; never zero |
| **Checkpoint** | Saved state of the agent after a step, in Postgres |
| **Consumer group** | Redis Streams feature: a group of consumers sharing one stream, each entry to one consumer |
| **Coordinator** | The Qdrant pod that receives a search and fans it out to all shards |
| **Dead letter** | A job moved aside after failing too many times |
| **Embedding** | A vector of numbers representing the meaning of a text |
| **Headless Service** | A Kubernetes Service whose DNS returns individual pod addresses |
| **Heartbeat** | Periodic "I'm alive" signal that renews a lease |
| **Idempotent** | Doing it twice has the same effect as once |
| **Lease** | Ownership that expires unless renewed |
| **PEL** | Pending Entries List: delivered but not-yet-acked stream entries |
| **Raft** | Consensus protocol; Qdrant uses it for cluster metadata |
| **Replica** | One copy of a shard |
| **Shard** | One partition of the dataset |
| **StatefulSet** | Kubernetes object for pods with stable names and their own disks |
| **TTL** | Time to live: when a key expires |
