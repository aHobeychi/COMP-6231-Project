# PRD v2: Live Wikipedia (fresh, self-updating, autoscaled)

> **Status: out of scope for the course deliverable.** Where this document disagrees with the
> GKE plan actually being built (region, node pools, Spot VMs, budgets), the current decisions win:
> `us-east1` / `us-east1-b`, one on-demand pool of 3 × e2-standard-2, see `infra/terraform/` and
> `docs/evidence/gcp-quotas/quotas.md`. Its §3 trial-limit facts are kept for reference only.

**Course:** COMP6231 Distributed Systems
**Date:** 2026-11-13
**Builds on:** `prd.md` (v1). v1 is built and running on kind: queue, LangGraph workers with
Postgres checkpoints, 3-node sharded and replicated Qdrant, cache, live dashboard (Logical,
Physical and Agent views, kill mode, slow motion, cache viewer). Everything in v1 stays. v2 changes
where the data comes from and adds a **write path**.

---

## 1. Why v2

**The index is stale.** Asked "Who is the prime minister of Canada?", the bot answers Justin
Trudeau. Mark Carney has held the office since March 2025. The v1 dataset
(`Supabase/wikipedia-en-embeddings`) was uploaded in **August 2023** from an older Simple English
Wikipedia dump. A chatbot over a frozen download is only as current as the day someone else built it.

**Three of the five course features are under-exercised by static data:**

| Feature | v1 (static data) | v2 (live data) |
|---|---|---|
| Replication and consistency | Nothing is written after the load, so stale reads cannot happen. The benchmark uses a scratch collection. | Pages are rewritten while users read them. Stale reads are real and measurable. |
| Data partitioning | 224k vectors fit on one machine. Sharding is shown, not needed. | Fresh data is about 2–3 times bigger, with **user-defined shard keys** and routed queries. |
| Horizontal scaling | Scaled by hand (`make scale-workers`). | Workers and embedders **autoscale on queue depth** (KEDA). The bulk load is a distributed batch job. |

## 2. Goals

1. **Fresh index:** built by us from Wikimedia's own dump (at most 1 week old), embedded with the
   **same model as v1** (`thenlper/gte-small`, 384 dimensions). The query side does not change.
2. **Self-updating:** a page edited on Wikipedia is searchable here within about **60 s** while the
   system runs.
3. **Gap-free after downtime:** the system catches up on everything it missed while it was off
   (cluster deleted, laptop closed), automatically, with no re-embedding of unchanged pages.
4. **The write path is visible** on the dashboard as a second flow next to the question path.
5. **Real consistency experiment:** reads that race writes, with injected network delay, measured
   per consistency setting.
6. **Same local and cloud setup as v1:** everything runs on the laptop (kind); GKE uses the same
   manifests, plus Spot workers and autoscaling.

### Success criteria

| # | Test | Pass |
|---|---|---|
| S1 | Ask "Who is the prime minister of Canada?" | Answers Mark Carney and cites the Simple Wikipedia "Mark Carney" page. |
| S2 | Edit a test page on test.wikipedia.org, then ask about the edit. | The new text is answered within 60 s. The dashboard shows the edit flowing from Wikipedia → reader → ingest queue → embedder → shards. |
| S3 | Stop the reader for 10 min, then start it. | It resumes from its saved cursor and replays the missed edits. Freshness lag returns under 60 s. No edit is lost (checked against Wikipedia's change-history API). |
| S4 | Delete the cluster, recreate it, restore from snapshot. | The index is back in minutes, then catch-up fills the gap since the snapshot. |
| S5 | Burst of 60 questions, then idle. | KEDA scales workers up, then down to 1 (or 0) when idle. On GKE, Spot nodes are added and removed. |
| S6 | Consistency probe with 300 ms delay injected on one node. | A table of stale-read rate and latency for consistency `1` / `majority` / `all`, with real measured numbers. |
| S7 | Ask a paraphrase of a cached question. | Semantic cache hit. Editing a page that the cached answer cites removes that entry. |

### Non-goals (v2)

- Full English Wikipedia (about 7M articles): too big for the laptop budget. Simple English is the corpus.
- Multilingual: designed for (shard key per language), but a stretch goal only (§13).
- Editing real Wikipedia. Demo edits go to **test.wikipedia.org** only.

---

## 3. Verified facts (checked 2026-11-13)

Every number the design depends on, with how it was checked. **Corrections** to things said
earlier in planning are flagged.

| Fact | Value | How checked |
|---|---|---|
| v1 dataset age | Uploaded 2023-08-03, from an older dump | Hugging Face API (`createdAt`) |
| Cohere multilingual dataset | Now `CohereLabs/wikipedia-2023-11-embed-multilingual-v3`, Nov-2023 dump, 100M–1B rows, not gated | Hugging Face API. **Not fresher in any useful way:** dropped. |
| Simple English Wikipedia size | **286,707 articles** | MediaWiki `siteinfo` statistics |
| Plain-text dump | **CirrusSearch dump**, weekly. Latest: **2026-11-08**, `simplewiki_content-20261108-00000.json.bz2`, 573 MB. Each page has `page_id`, `version` (revision id), `timestamp`, `title`, clean `text`, `redirect` info. | dumps.wikimedia.org listing, plus reading the first records |
| XML dump (alternative) | Monthly (**correction:** not twice a month). Latest 2026-11-01, 360 MB, raw wikitext. | dumps.wikimedia.org listing |
| Fetch one page in the same format | `action=query&prop=cirrusdoc` returns the **same document as the dump**, for the current revision (tested on "Mark Carney": `version` = latest revid) | MediaWiki API |
| Live edit stream | EventStreams `recentchange`, public, no key. **32 events/s** overall, **4.8/s** article edits across all Wikipedias, about 2/s on English. **Correction:** not "hundreds per second". | 20 s sample |
| Stream replay (rewind) | `?since=` / `Last-Event-ID` work. History kept for **about 7 days** (asking for 10 days back returned 7). | Live requests at 1, 6 and 10 days back |
| Change-history API retention | `list=recentchanges` goes back **30 days** on simplewiki and enwiki. **Correction:** not 90. | Oldest entry 2026-10-14 |
| Demo edits | test.wikipedia.org edits appear in the same stream (`wiki=testwiki`) | Found in a replayed sample |
| Our embedding throughput | **32–40 passages/s per process** (gte-small, CPU, about 136 tokens per passage). More threads per process did **not** help (1: 32/s, 2: 40/s, 4: 34/s). Throughput scales by **adding processes**. | Benchmark in the toolbox pod on kind |
| Qdrant user-defined sharding | `sharding_method=custom`, shard keys created up front, `shard_key` on writes and reads. Available since 1.7. | Qdrant docs |
| KEDA Redis Streams scaler | Scales on pending entries or consumer-group lag. **Scale to zero needs Redis 7+.** We run Redis **7.4.12**. | KEDA docs + `redis-server --version` |
| GKE management fee | $0.10/cluster-hour. **$74.40/month free credit** per billing account covers **one zonal** cluster. Not usable for compute or regional clusters. | Google pricing page (via search) |
| GCP free trial | $300 for **90 days**. **Compute Engine limited to 8 cores at once** during the trial (quota increase can be requested, or upgrade to paid and keep the remaining credit). | Free Trial terms + docs |
| e2-standard-2 (2 vCPU, 8 GB), us-central1 | about **$0.067/h** on-demand (~$49/mo); Spot about **$0.03–0.035/h** | Third-party price trackers (consistent); check in the GCP calculator |
| e2-highmem-2 (2 vCPU, 16 GB) | about **$0.090/h** (~$66/mo) | Third-party price trackers |
| pd-balanced disk | about **$0.10–0.12/GB-month** | Third-party price trackers |
| Supabase free plan | **500 MB** database, **paused after 1 week** without activity | Supabase pricing page |
| OpenRouter prices (per 1M tokens, in / out) | `deepseek/deepseek-chat` (current) **$0.257 / $1.029**; `deepseek/deepseek-v4-flash` **$0.09 / $0.18**; `qwen/qwen3.7-flash` **$0.03 / $0.13** | OpenRouter `/api/v1/models`, live |
| Our tokens per question (measured) | rewrite ≈ 40 in / 5 out; answer ≈ 900–1,600 in / 40–130 out | Dashboard Agent view |

---

## 4. Architecture

The read path (gateway → queue → workers → Qdrant / OpenRouter / Postgres) is **unchanged**.
v2 adds a write path that keeps Qdrant current:

```
                    ┌──────────── WRITE PATH (new) ─────────────────────────────────────────────┐
 dumps.wikimedia ──▶│ bulk-loader Job ─┐                                                         │
 (weekly CirrusSearch)                  │                                                        │
 Wikipedia API ────▶│ catch-up (in reader) ─┤──XADD──▶ Redis stream `ingest` ──▶ embedder × N ──▶ │──▶ Qdrant collection `wiki_live`
 (recentchanges, 30 d)                  │   (consumer group `embedders`)     (KEDA-autoscaled)  │      (shard keys, rf 2)
 EventStreams ─────▶│ stream-reader (1)─┘                                        │              │
 (live, 7 d replay) │      │ cursor ─▶ Postgres `ingest_cursor`                   │ fetch page   │
                    │      └ events ─▶ dashboard                                  └─▶ Wikipedia API (rate-limited, shared token bucket in Redis)
                    └──────────────────────────────────────────────────────────────────────────┘
                    ┌──────────── READ PATH (v1, plus semantic cache) ─────────────────────────┐
 browser ─▶ gateway ─▶ exact cache ─▶ semantic cache ─▶ queue `jobs` ─▶ worker × N (KEDA) ─▶ Qdrant / OpenRouter / Postgres
                    └──────────────────────────────────────────────────────────────────────────┘
```

### Three sources, one queue

All three sources produce the **same message**: `{page_id, title, wiki, rev_id, kind (edit|new|delete|move), source, event_ts}`.
The embedders do not care where a message came from.

| Source | When it runs | Covers | Rule |
|---|---|---|---|
| **Snapshot** (CirrusSearch dump) | First build, or after more than 30 days off | Every article as of the dump date | Its text is used directly; no page fetch needed. |
| **Catch-up** (`list=recentchanges`) | On reader start, when the cursor is older than about 7 days | Pages changed between the cursor (or the dump date) and now | Enqueue each changed page once, de-duplicated. |
| **Live** (EventStreams) | Always, while running | Each edit as it happens | Reconnect with `since=` the saved cursor time, which replays up to about 7 days. |

**Recovery rule** (the reader decides at start-up):
cursor age < 7 days → replay the stream from the cursor. 7–30 days → catch-up API, then stream.
More than 30 days, or no index → load the newest weekly dump, then catch-up from the dump date.
The dump is at most 7 days old, inside both windows, so there is **never a gap**.
This is "snapshot + log replay", the same recovery idea as database WALs and Kafka.

---

## 5. Data model

New collection **`wiki_live`**. v1's `wikipedia` collection is kept until the switch-over, for comparison.

| Setting | Value | Why |
|---|---|---|
| Vectors | 384, cosine, `gte-small` | Same model as the query side. No change for workers. |
| Sharding | `sharding_method=custom`, shard keys **`simple`** (3 shards) and **`test`** (1 shard), `replication_factor=2` | Shard-key routing is real: questions go to `simple`, demo edits live in `test`. A key per language later (§13). |
| Storage | Original vectors **on disk**. **int8 scalar quantization** kept in RAM. Payload on disk. | About 0.3 GB of RAM per copy for 700k passages instead of 1.1 GB. |
| Point id | `uuid5(wiki:page_id:chunk_no)` | Re-processing a page overwrites, never duplicates (idempotent). |
| Payload | `wiki, page_id, title, url, chunk_no, n_chunks, text, rev_id, rev_ts, source` | `rev_id` gives "newer wins" ordering. `source` shows dump vs live on the dashboard. |
| Payload indexes | `page_id` (integer), `rev_id` (integer) | Fast deletion of a page's old chunks. |

**Chunking:** split `text` on paragraph boundaries into passages of at most about 200 words (gte-small reads 512 tokens).
Each passage is prefixed with `Title: … Content:` exactly like the v1 data, so embeddings are comparable.
Redirect pages and non-article namespaces are skipped.
**Estimate:** 286,707 articles → about **450k–700k passages** (to be measured in M9; v1 had 224k).

**Page update** (embedder):
1. Read the stored `rev_id` of chunk 0. If it is ≥ the message's `rev_id`, skip: stale or duplicate.
2. Fetch the page (`prop=cirrusdoc`). Chunk, embed, and upsert chunks `0..n-1` with the new `rev_id`.
3. **Then** delete points with this `page_id` and `rev_id` < new (old chunks left over when the page got shorter).
   Upsert first, delete second: a reader never sees the page missing.
4. Delete → remove all chunks of the page. Move → re-fetch under the new title.
5. **Coalescing:** a burst of edits to one page keeps only the newest. The reader stores
   `ingest:latest:{page_id}=rev_id`, and embedders drop messages older than that.

---

## 6. Functional requirements

### 6.1 Bulk load (distributed batch)
- A `bulk-loader` Job streams the weekly CirrusSearch dump (bz2 JSON lines) and **enqueues pages in batches of 50** onto `ingest` (with their text inline; no API fetch).
- Embedders do the work. The measured rate is 32–40 passages/s **per process**, so the load is fast only when spread out: about **6–8 embedder pods** locally → roughly **30–60 min** for the whole wiki. A single process would need 3–6 h. This is the horizontal-scaling demo for the write path.
- Progress (pages queued, embedded, passages/s, ETA) is shown on the dashboard. The job is safe to rerun (deterministic ids, `rev_id` check).
- After the load, a **Qdrant snapshot** per shard is saved (to a local folder on kind, a GCS bucket on GKE). Restoring it means S4 needs no re-embedding.

### 6.2 Stream reader (singleton)
- Deployment with `replicas: 1` and `strategy: Recreate` (two readers would double-enqueue; harmless because of idempotency, but wasteful).
- Subscribes to `recentchange` filtered to `wiki in {simplewiki, testwiki}`, `namespace == 0`, and edits, creations, deletions and moves. Bot edits are **included** (they change content).
- After each successful `XADD`, it saves the cursor (`meta.dt` + event id) to Postgres `ingest_cursor` every 2 s. Delivery is **at-least-once**; duplicates are absorbed by step 1 of the page update.
- On start it runs the **recovery rule** (§4). Sends a descriptive `User-Agent` per Wikimedia policy (contact: see §12).
- Emits `ingest_event` events (title, wiki, rev, lag) for the dashboard.

### 6.3 Embedders
- Same code shape as v1 workers: consumer group `embedders`, heartbeat, re-claim after 10 s, dead-letter after 3 deliveries. A crashed embedder's batch is finished by another.
- Calls to the Wikipedia API go through a **shared token bucket in Redis** (for example 5 requests/s cluster-wide) with `maxlag`. This is distributed rate limiting: N pods share one budget.
- Emits `ingest_applied` (page, rev, chunks, shard key, lag) events.

### 6.4 Freshness metrics
- **Freshness lag** = now − `event_ts` of the last applied edit. **Backlog** = `ingest` length + pending.
- **Applied/s** and **dropped as stale/duplicate/s**. All shown in the bottom bar and the Resilience tab.

### 6.5 Real consistency experiment (replaces the scratch-collection benchmark)
- **Delay injection:** a `chaos-agent` DaemonSet (privileged, `NET_ADMIN`, host network) runs `tc qdisc … netem delay Xms` on its node. The dashboard's kill bar gets "🐢 +300 ms" per machine. It works the same on kind and GKE Standard, and is part of the opt-in chaos component.
- **`make consistency-probe`:** for each read consistency (`1`, `majority`, `all`) and write ordering, it writes a new revision of a probe page in the `test` shard key, then immediately reads it back N times. It reports **stale-read rate**, p50 and p95 latency, and errors, with and without delay, and with one Qdrant pod down.
- The S2 demo: edit test.wikipedia.org, watch it appear. Editing there while logged out shows your IP address publicly, so use a Wikimedia account.

### 6.6 Autoscaling (KEDA)
- `ScaledObject` for **workers** (stream `jobs`, group `workers`) and **embedders** (stream `ingest`, group `embedders`). Scale on lag/pending; min 1 for workers (0 is optional), min 0 for embedders, max 8.
- GKE: the worker/embedder node pool is **Spot**, with cluster autoscaler 0–4 nodes. Spot preemption is a real, unplanned fault the system must handle.
- The dashboard shows desired vs ready replicas and why (the queue lag that triggered the scale-up).

### 6.7 Semantic cache, invalidated by the write path
- Two levels: **L1 exact** (v1, hash of the normalised question) and **L2 semantic**: a small Qdrant collection `answer_cache` keyed by question embedding. A hit needs similarity ≥ **0.95** (to tune: at least 30 paraphrase pairs and 30 near-miss pairs in M14).
- Each cache entry records the `page_id`s it cited. Redis `cachedeps:{page_id}` → cache keys.
- When an embedder applies a new revision of a page, it **evicts every cached answer that cited that page** and emits `cache_invalidated`. This is cache invalidation driven by data change, not just TTL.
- The gateway needs gte-small to embed questions for L2. Same image; it adds about 150 MB of memory to the gateway.

### 6.8 LLM
- Switch the default model only after an A/B test: about 20 fixed questions on `deepseek/deepseek-chat` vs `deepseek/deepseek-v4-flash`, scored for correctness and citations. Model choice stays an env var.
- Keep the OpenRouter credit limit on the key.

### 6.9 Housekeeping
- **Checkpoint pruning:** a CronJob deletes LangGraph checkpoint rows of jobs finished more than 24 h ago. This keeps Supabase far below 500 MB; usage is shown on the dashboard.
- **Supabase keep-alive:** the reader's cursor writes count as activity; `make check-db` remains.

### 6.10 Dashboard additions
- **Write path** in the Logical view: Wikipedia (external) → stream reader → `ingest` pipe → embedder cards (same style as workers) → the shard that took the write, with a **shard-key label** on each Qdrant card. Writes use a different dot colour from questions.
- **Live edits ticker:** title, wiki, "applied 4.2 s after the edit".
- **Bottom bar:** freshness lag, backlog, applied/s.
- **Bulk-load panel:** progress, rate, ETA, per-embedder throughput.
- **Kill bar:** "🐢 +300 ms" delay toggle per machine. Stopping the reader is a new kill target, to demonstrate S3.
- **Cache tab:** L1 and L2 entries, similarity of the last hit, invalidations with the page that caused them.
- Agent view: unchanged (it shows `rev_ts` of cited passages, so "answered from an edit 40 s old" is visible).

### 6.11 Cloud operations
- **`make gke-up`:** Terraform cluster (1 zonal cluster; data pool 3× e2-standard-2 on-demand; Spot pool 0–4 e2-standard-2) → deploy → restore Qdrant snapshot from GCS → reader catches up.
- **`make gke-down`:** snapshot Qdrant to GCS → save the cursor → delete the cluster. Nothing billable but the bucket and image registry remains.
- **Budget alerts** at $50 and $100 (Terraform `google_billing_budget`).

---

## 7. Infrastructure changes

| Area | v1 | v2, local (kind) | v2, GKE |
|---|---|---|---|
| Nodes | 3 workers | Same 3. Docker: 10 CPUs and 14 GB available (current settings). | **Data pool:** 3× e2-standard-2, on-demand (Qdrant, Redis, gateway, dashboard, reader). **Spot pool:** 0–4× e2-standard-2 (workers, embedders). |
| Qdrant | 224k × 384 float32, about 0.35 GB per copy | 450–700k passages, int8 in RAM: about 0.2–0.3 GB per copy; vectors on disk; `persistence.size` 4 → **10 Gi** | Same values; storage class `standard-rwo` |
| New workloads | — | stream-reader (1), embedders (KEDA 0–8), bulk-loader Job, chaos-agent DaemonSet (opt-in), checkpoint-pruner CronJob | Same manifests |
| KEDA | — | Helm install (`kedacore/keda`) | Same |
| Postgres | Checkpoints | + `ingest_cursor` table, pruning | Same Supabase project |
| Snapshots | — | Local folder volume | GCS bucket |
| Free-trial limit | — | — | 6 vCPU (data pool) + Spot pool must stay ≤ **8 vCPU total during the trial** → cap the Spot pool at 1 node, or upgrade to paid billing (remaining credit is kept) |

---

## 8. Costs

### 8.1 Google Cloud (us-central1, estimates from third-party price trackers; check in the GCP calculator)

| Item | Unit price | 24/7 per month | Per day |
|---|---|---|---|
| Data pool: 3× e2-standard-2 on-demand | ~$0.067/h each | ~$147 | ~$4.80 |
| Spot pool: average 1–2× e2-standard-2 | ~$0.03–0.035/h each | ~$25–50 | ~$0.80–1.70 |
| GKE management fee | $0.10/h | $0 (covered by the $74.40 zonal free credit) | $0 |
| Disks (pd-balanced, about 40 GB) | ~$0.10–0.12/GB-mo | ~$4–5 | ~$0.15 |
| GCS snapshots + Artifact Registry (a few GB) | cents/GB-mo | ~$1 | — |
| Optional public dashboard (load balancer) | — | ~$18 | ~$0.60 |
| **Total** | | **~$180–220** | **~$6–7** |

**Usage plan** (only up for development and the days before the demo):

| Scenario | Estimate |
|---|---|
| One 8-hour working day, then `make gke-down` | ~$2–2.50 |
| 2 weeks of evening development + 3 days up non-stop before the demo | ~$50–60 |
| **Against the $300 / 90-day free-trial credit** | ≤ 20 % of the credit |

Watch: the **8-core trial cap** (§7). The **90-day expiry**: start the trial no more than 90 days before the demo.
Things billed while the cluster is down: bucket and registry only (cents). Each team member can have their own trial,
and the course instructor can request Google education credits.

Going multilingual (§13) would move the data pool to 3× e2-highmem-2 (~$0.090/h each): about +$50/month at 24/7.

### 8.2 LLM (OpenRouter, live prices)

| Model | Per question (measured tokens) | 10,000 questions |
|---|---|---|
| `deepseek/deepseek-chat` (current) | ~$0.0004 | ~$4 |
| `deepseek/deepseek-v4-flash` | ~$0.00013 | ~$1.30 |
| `qwen/qwen3.7-flash` | ~$0.00005 | ~$0.50 |

The **write path uses no LLM and no paid API**: embeddings are computed by our own gte-small on cluster CPU.
Traffic mode during demos costs about $0.01/min on the current model.

### 8.3 Other services
Supabase free (500 MB, kept small by pruning). Hugging Face and Wikimedia dumps/APIs: free (respect the User-Agent and rate-limit policy).

---

## 9. Demo script additions (after the v1 script)

| # | Do | Shows |
|---|---|---|
| D1 | "Who is the prime minister of Canada?" in the Agent view | Fresh data: Carney, citing the page with its revision date. |
| D2 | Edit a page on test.wikipedia.org (projected), then ask about it | The write path on the dashboard, in 60 s or less, end to end. |
| D3 | Stop the reader (kill bar), keep talking 2 min, start it | Backlog builds and drains. Cursor replay. "0 edits missed". |
| D4 | ▶ Traffic burst | KEDA adds workers; idle → scales down. On GKE, Spot nodes appear. |
| D5 | 🐢 +300 ms on one machine + `make consistency-probe` | The stale-read table: `1` fast but sometimes stale, `all` never stale but slower. |
| D6 | Ask a cached question in other words; then edit its source page | Semantic hit, then automatic invalidation. |

---

## 10. Milestones

| M | Name | Done when |
|---|---|---|
| M9 | Dump → passages | Parser for the CirrusSearch dump; chunking; **measured passage count**; `wiki_live` collection with shard keys and int8 quantization. |
| M10 | Ingest queue + embedders | `ingest` stream, embedder pods with heartbeat/re-claim, idempotent page update (§5). Bulk load completes on kind with 6–8 embedders; time and passages/s recorded. Snapshot saved. S1 passes. |
| M11 | Stream reader + recovery | Live stream, cursor in Postgres, recovery rule (stream replay / catch-up API / dump). S2 and S3 pass. |
| M12 | Dashboard write path | Write-path flow, freshness lag, backlog, edits ticker, bulk-load panel. |
| M13 | KEDA | ScaledObjects for workers and embedders; S5 passes on kind. |
| M14 | Semantic cache + invalidation | L2 cache, threshold tuned on paraphrase pairs, invalidation by page. S7 passes. |
| M15 | Consistency experiment | chaos-agent delay injection, `consistency-probe`, results table. S6 passes. |
| M16 | GKE | Terraform (2 node pools, budget alerts), `gke-up` / `gke-down` with GCS snapshot, Spot preemption observed. S4 passes in the cloud. |
| M17 | Model A/B + housekeeping | Model decision recorded; checkpoint pruner; runbook and tutorial updated. |

M9–M12 deliver the core story (fresh + live). M13–M15 strengthen features 1, 4 and 5. M16 is the cloud run.

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Passage count much higher than estimated → slow load, more RAM | Measured in M9 before committing. Limit passage size; int8 quantization; on-disk vectors. |
| Laptop CPU: 6–8 embedders + Qdrant + workers compete | Bulk load is a one-off (run once, snapshot, restore). Pause traffic during the load. |
| Wikimedia API rate limits / etiquette | Shared token bucket, `maxlag`, descriptive User-Agent, dump text for the bulk load (no API calls). |
| Stream disconnects | Reconnect with `since=` cursor. At-least-once + idempotent updates. |
| Stale reads too rare to show on one laptop | `netem` delay injection makes the window large and repeatable. |
| Semantic cache false hits (answers to a different question) | High threshold, tuned on near-miss pairs; L2 hits labelled "similar question" in the UI; invalidation on edit. |
| Free-trial 8-core cap; 90-day expiry | Cap the Spot pool or upgrade billing; start the trial late enough. |
| Supabase 500 MB / weekly pause | Checkpoint pruning; cursor writes keep it active. |
| Spot preemption during the live demo | It is the point (fault tolerance), but the data pool is on-demand so Qdrant/Redis are not preempted. |

## 12. Open questions

1. **User-Agent contact:** Wikimedia asks for a contact in the User-Agent. Which address or URL should we use (a team address or the course repo, not a personal email)?
2. **Demo date:** decides when to start the GCP trial (90-day window).
3. **Default LLM:** decided by the M17 A/B test.
4. **Keep v1's `wikipedia` collection** after the switch-over (for a side-by-side "stale vs fresh" demo), or delete it to save RAM?

## 13. Stretch: multilingual

Add a shard key per language (`fr`, `es`, …) from each wiki's CirrusSearch dump and stream, and switch
to a multilingual model (for example `intfloat/multilingual-e5-small`, also 384 dimensions). This changes
the **query side** (new model, re-embed `simple` too) and roughly doubles RAM per added large language → e2-highmem-2 data pool.
The gateway detects the question language and routes it to that shard key.

## 14. Sources

- Wikimedia dumps: https://dumps.wikimedia.org/other/cirrus_search_index/ and https://dumps.wikimedia.org/simplewiki/
- EventStreams: https://stream.wikimedia.org/v2/stream/recentchange
- MediaWiki API (siteinfo, recentchanges, cirrusdoc): https://simple.wikipedia.org/w/api.php
- Hugging Face datasets API: https://huggingface.co/api/datasets/Supabase/wikipedia-en-embeddings
- OpenRouter models API: https://openrouter.ai/api/v1/models
- Qdrant distributed deployment / custom sharding: https://qdrant.tech/documentation/distributed_deployment , https://api.qdrant.tech/api-reference/distributed/create-shard-key
- KEDA Redis Streams scaler: https://keda.sh/docs/2.18/scalers/redis-streams
- GKE pricing and free tier: https://cloud.google.com/kubernetes-engine/pricing
- GCP free trial terms (8-core limit): https://cloud.google.com/terms/trial , https://docs.cloud.google.com/free/docs/free-cloud-features
- Supabase pricing: https://supabase.com/pricing
- e2 prices (third-party trackers): https://calculator.holori.com/gcp/vm/e2-standard-2 , https://calculator.holori.com/gcp/vm/e2-highmem-2/us-central1 , https://gcloud-compute.com/pd-balanced.html
