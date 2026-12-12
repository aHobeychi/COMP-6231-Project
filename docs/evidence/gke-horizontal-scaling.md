# Horizontal scaling on GKE

## Claim

Questions go into a Redis queue and any worker pod can take any job, so adding worker pods should raise throughput without code changes. The target was at least **2.5x** more questions per minute when going from 1 to 3 workers. The result is about **3.0x** with the stub LLM and **3.85x** with the real LLM.

## Method

- **Environment:** GKE cluster `wikibot`, 3 x e2-standard-2 nodes, zone us-east1-b, one worker pod per node.
- **Benchmark:** 60 distinct questions at concurrency 20, sent through the real request path (gateway, Redis queue, workers). The cache was bypassed (`no_cache`), so every question reached a worker. Each worker takes one job at a time.
- **Stub runs:** `make demo-scale` switches the workers to the stub LLM (fixed delay, so the numbers measure the system and not OpenRouter latency) and runs the benchmark at 1 worker and then at 3. It was run twice.
- **Real LLM run:** the same benchmark with `LLM_MODE=openrouter`, at 1 worker and then at 3, run once.

## Results

Run on 2026-12-11.

| Run | Workers | OK / 60 | Wall time (s) | Questions/min | p50 (s) | p95 (s) | Workers used |
|---|---|---|---|---|---|---|---|
| Stub 1 | 1 | 60 | 416.7 | 8.6 | 135.51 | 140.06 | 1 |
| Stub 1 | 3 | 60 | 138.2 | 26.1 | 42.15 | 48.61 | 3 |
| Stub 2 | 1 | 60 | 411.4 | 8.8 | 133.56 | 141.01 | 1 |
| Stub 2 | 3 | 60 | 135.2 | 26.6 | 41.18 | 47.12 | 3 |
| Real LLM | 1 | 60 | 306.5 | 11.7 | 101.18 | 108.09 | 1 |
| Real LLM | 3 | 60 | 80.0 | 45.0 | 25.49 | 28.17 | 3 |

Speedup from 1 to 3 workers (questions per minute):

| Run | Speedup | Target met (2.5x) |
|---|---|---|
| Stub 1 | 3.03x | Yes |
| Stub 2 | 3.02x | Yes |
| Real LLM | 3.85x | Yes |

Questions answered per worker at 3 workers:

| Run | Worker A | Worker B | Worker C |
|---|---|---|---|
| Stub 1 | 20 | 20 | 20 |
| Stub 2 | 20 | 20 | 20 |
| Real LLM | 21 | 20 | 19 |

## Findings

- **Throughput scaled close to linearly with the stub.** Three workers gave about 3.0x the throughput of one in both runs, and the two runs differ by about 2%.
- **Latency fell with throughput.** p50 dropped from about 134 s to about 42 s (stub) and from 101 s to 25 s (real LLM). With 20 questions submitted at once, most of the latency is time waiting in the queue, which is consistent with one worker at about 6.9 s per question (20 x 6.9 s is about 137 s).
- **Load was spread evenly.** Each worker answered an equal share of the questions.
- **The workers ran on separate machines.** Before the second stub run, there was one worker on each of the three nodes.
- **The real LLM run was above 3x.** A speedup of 3.85x is more than three workers should give. It was run once and the cause was not investigated. Possible causes, not checked: the 1-worker run started right after a worker restart (cold embedding model and caches), or OpenRouter latency differed between the two runs.
- **The real LLM was faster than the stub at 1 worker** (11.7 vs 8.8 questions/min, about 5.1 s vs 6.9 s per question), so the stub's fixed delay was slower than the real calls in this run.

## Limitations

- The point where scaling stops was not measured. No run above 3 workers was done, so there is no evidence of a limit from Redis, Postgres, Qdrant or node CPU.
- The real LLM comparison is a single run.

## Observation during setup

After the cluster was resumed from 0 nodes, `qdrant-0` stayed Pending with an `Insufficient cpu` scheduling error. Node `g4rx` had 95% of its CPU requested, because the dashboard, gateway, Redis, toolbox and all 3 workers had been scheduled onto the first node to become ready, and Qdrant allows only one pod per node. Scaling the workers to 0 and back to 3 freed the space, `qdrant-0` started, and the workers spread across the three nodes.

## 2-minute demo script

A full `make demo-scale` takes about 9 minutes (1 worker about 7 minutes, 3 workers about 2.3 minutes), so the demo shows the saved results and scales the workers live on the dashboard.

| Time | On screen | Say |
|---|---|---|
| 0:00 | The diagram: gateway, Redis, workers. | "Questions go into a Redis queue. Any worker can take any job, and workers keep no state, so adding workers should add throughput." |
| 0:20 | The saved results table. | "Same benchmark twice: 60 questions at 1 worker, then at 3. The LLM is a stub, so we measure our system, not OpenRouter." |
| 0:40 | Dashboard with Traffic on: `make scale-workers N=1`, then `make scale-workers N=3`. | "One worker box, always busy, the queue backing up." Then: "Now 3 workers start (Pending, then Running) and all three stay busy." |
| 1:20 | The results table. | "Questions per minute went from 8.8 to 26.6, p95 latency from 141 s to 47 s. Each of the three workers answered 20 of the 60 questions." |
| 1:45 | Close. | "That is about 3x more throughput with 3 workers, against our target of 2.5x. We did not measure where it stops scaling." |
