# Distributed caching on GKE

## Claim

A repeat question is answered from Redis in under 50 ms, with no worker, Qdrant or LLM involved. In the test, 20 repeats of one question took 4.5 ms at the median and 10.3 ms at the worst, measured from a pod next to the gateway. Every repeat was served from the cache, and a differently spelled version of the same question was a hit too.

## Method

- **Environment:** GKE cluster `wikibot`, 3 x e2-standard-2 nodes, zone us-east1-b, workers on the real LLM (`openrouter`), Redis as a single pod shared by the gateway and all workers.
- **Start state:** the cache was cleared with `make cache-clear` (79 keys deleted).
- **Requests:** sent to the gateway's `POST /ask` from the toolbox pod inside the cluster, so the numbers do not include the laptop's network path. The question was "Who was Marie Curie?".
  1. One first request (a miss), then waiting for the worker's answer.
  2. 20 repeats of the same question, timing each round trip.
  3. One request with the same question spelled differently (`  WHO was   marie CURIE?  `).
- **Evidence:** the response's `source` and `latency_ms` fields, the newest 40 events in the Redis stream `events`, and the TTL of the cache key in Redis.

## Results

### Timing

| Request | Source | Time |
|---|---|---|
| First (a miss) | `worker` | 35 ms to get a job id back; the job was answered by `worker-7fb8d445bf-2g9km` |
| 20 repeats | `cache` | round trip p50 **4.5 ms**, max **10.3 ms** |
| Last repeat, gateway-side | `cache` | `latency_ms` = 0.54 |
| Same question, different case and spacing | `cache` | 4.9 ms |

### What the system did (`events` stream, newest first, 40 events)

| Events | What they show |
|---|---|
| 21 x `cache_hit` | the 20 repeats and the differently spelled request |
| `job_done`, `checkpoint_saved`, `step_done`, `llm_call`, `llm_started`, `step_started` | the first question's answer step (LLM) |
| `checkpoint_saved`, `step_done`, `check_result`, `step_started` | the first question's check step |
| `checkpoint_saved`, `step_done`, `qdrant_search`, `step_started` | the first question's search step (Qdrant) |
| `checkpoint_saved`, `step_done`, `llm_call`, `llm_started`, `step_started` | the first question's rewrite step (LLM) |

### Cache entry

| Key | TTL left |
|---|---|
| `cache:f6d4dd938310e29b63194418c1cda147` | 86,382 s (about 24 h) |

## Findings

- **Well under 50 ms.** The slowest of the 20 repeats was 10.3 ms, about a fifth of the limit, and the median was 4.5 ms.
- **The repeats never reached the rest of the system.** The response `source` was `cache` for all of them, and the 21 cache hits are not interleaved with any `job_queued`, `job_claimed`, `qdrant_search` or `llm_started` event. The first question, by contrast, went through the whole pipeline: rewrite (LLM), search (Qdrant), check, answer (LLM), then `job_done`.
- **The cache is shared.** The answer was produced by one worker and later served to repeat requests by the gateway.
- **Questions are normalised.** The same question with different capitalisation and extra spaces hit the same entry.
- **Entries expire after about 24 hours,** matching the design.

## Limitations

- The time to produce the first answer was not measured in this run. The 35 ms is only the time to get a job id back.
- The timings are from inside the cluster, to the gateway. A browser or a laptop adds its own network latency on top.
- One question was tested. The `latency_ms` value was printed only for the last repeat.
- Redis runs as a single pod with persistence off, so the cache is lost if that pod restarts.

## 2-minute demo script

On screen: the dashboard in Logical view with the Chat tab open, and the real LLM on. Clear the cache beforehand so the first question is a miss.

| Time | On screen | Say |
|---|---|---|
| 0:00 | The gateway, Redis and workers in the diagram. | "Answers are cached in Redis, which is shared by the gateway and all workers." |
| 0:15 | Chat: ask "Who was Ada Lovelace?". | "First time: it goes through the queue to a worker, which rewrites the question, searches Qdrant, checks the results and asks the LLM. That takes several seconds." |
| 0:50 | The answer, with the worker badge. | "The answer is stored in Redis for 24 hours." |
| 1:00 | Ask the same question again. | "Same question again." |
| 1:10 | The `cache` badge and the latency. | "Answered from the cache in a few milliseconds. The animation only goes from the client to the gateway to the cache and back: no worker, no Qdrant, no LLM." |
| 1:30 | The Cache tab. | "Here is the entry in Redis with its age and expiry. In our measurements, 20 repeats took 4.5 ms at the median, 10.3 ms at the worst, against a target of 50." |
| 1:50 | Close. | "The limit is that Redis is one pod without persistence, so a restart empties the cache." |
