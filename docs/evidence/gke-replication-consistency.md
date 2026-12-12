# Replication and consistency on GKE

## Claim

With one Qdrant pod down, searches still succeed, and every shard still has at least one live copy. In the test, all 12 end-to-end questions were answered while `qdrant-2` was down, and searches that picked the missing pod failed over to another one. The consistency benchmark shows what stops working: reads with `consistency=majority` or `all` failed on every operation, and writes with `strong` ordering failed on 69 of 100.

## Method

- **Environment:** GKE cluster `wikibot`, 3 x e2-standard-2 nodes, zone us-east1-b, Qdrant v1.20.1 as a 3-pod StatefulSet, collection `wikipedia` with 6 shards x 2 replicas. Run on 2026-12-12.
- **Pod down:** `make qdrant-down` runs `kubectl scale sts/qdrant --replicas=2`, which stops `qdrant-2` and keeps its disk. `make qdrant-up` scales back to 3.
- **Consistency benchmark:** `make consistency-bench` runs `wikibot.tools.consistency_bench` in the toolbox pod. For each setting it runs 100 operations through one coordinator pod (`qdrant-0` in both runs) and prints p50, p95 and the number of errors. It was run once with all pods up (`all-up`) and once with `qdrant-2` down (`one-down`).
- **End-to-end check:** `bench_scale` sent 12 questions (concurrency 4, real LLM, cache bypassed) through the gateway, queue, workers and Qdrant, once with all pods up and once with `qdrant-2` down.
- **Search events:** the `qdrant_search` events in the Redis stream record the coordinator pod of each search and any failover.
- **Layout:** `make shards` before, during and after.

## Results

### Consistency benchmark (100 operations per setting)

| Setting | All up: p50 / p95 (ms) | All up: errors | One down: p50 / p95 (ms) | One down: errors |
|---|---|---|---|---|
| read, `consistency=1` | 24.9 / 90.1 | 0 | 22.4 / 175.6 | 0 |
| read, `consistency=majority` | 27.8 / 141.0 | 0 | not available | **100** |
| read, `consistency=all` | 21.0 / 59.0 | 0 | not available | **100** |
| write, `wcf=1`, ordering `weak` | 9.7 / 14.5 | 0 | 8.3 / 16.6 | 0 |
| write, `wcf=1`, ordering `medium` | 10.8 / 16.9 | 0 | 8.0 / 12.7 | 0 |
| write, `wcf=1`, ordering `strong` | 10.9 / 17.0 | 0 | 9.2 / 12.6 | **69** |
| write, `wcf=2`, ordering `weak` | 10.4 / 17.4 | 0 | 7.7 / 10.9 | 0 |
| write, `wcf=2`, ordering `medium` | 11.4 / 16.9 | 0 | 7.8 / 10.5 | 0 |
| write, `wcf=2`, ordering `strong` | 11.6 / 19.1 | 0 | 9.6 / 12.1 | **69** |

Every failed operation returned `Unexpected Response: 500 (Internal Server Error)`. The latencies for the two `strong` rows with errors were printed next to the 69 errors, and how the tool computes them for failed operations was not checked.

### End-to-end questions (12 questions, concurrency 4, real LLM)

| Run | OK / 12 | Wall time (s) | Questions/min | p50 (s) | p95 (s) | Answered per worker |
|---|---|---|---|---|---|---|
| All up | 12 | 21.6 | 33.3 | 5.32 | 7.85 | 4 / 4 / 4 |
| `qdrant-2` down | 12 | 22.4 | 32.1 | 6.15 | 10.06 | 4 / 4 / 4 |

### Searches with `qdrant-2` down (`qdrant_search` events)

| Item | Result |
|---|---|
| Searches | 12, all with `status: ok` |
| Coordinators used | `qdrant-0`: 9, `qdrant-1`: 3, `qdrant-2`: 0 |
| Searches that failed over | 5 of 12 |
| Failover error | `[Errno -2] Name or service not known` for `qdrant-2`, then the search succeeded on `qdrant-0` |
| Search latency (`latency_ms`) | 176 to 824 ms |
| Search latency, same kind of query with all pods up | 19 to 55 ms (7 events seen) |

### Layout (`make shards`)

| Moment | Pods down | Rows | Distinct points |
|---|---|---|---|
| Before | none | 12, all `Active`, counts as in the partitioning report | 224,482 |
| `qdrant-2` down | `qdrant-2 (ConnectError)` | 12 rows, but no point counts for the `qdrant-2` rows | 224,482 |
| After `make qdrant-up` | none | 12, all `Active`, same counts as before | 224,482 |

With `qdrant-2` down, shards 0, 1, 3 and 4 had one live copy and shards 2 and 5 had both. This is calculated from the layout.

## Findings

- **Searches survived the loss of a pod.** All 12 questions were answered, and no data was lost: the tool still counted 224,482 distinct points from the live pods.
- **Failover worked.** Whenever the round-robin picked `qdrant-2`, the search recorded the error and succeeded on another pod. This happened for 5 of the 12 searches.
- **Only the weakest read setting kept working.** `consistency=1` had no errors, while `majority` and `all` failed on all 100 operations. With a replication factor of 2, a majority is both replicas, so this is what you would expect.
- **Strong write ordering failed, weak and medium did not.** `strong` ordering failed on 69 of 100 writes, with either write consistency factor. This is close to the 4 of 6 shards (67%) that had a copy on the missing pod, but that explanation was not tested.
- **`wcf=2` writes did not fail with `weak` or `medium` ordering,** although only one replica of some shards was alive. We did not investigate why.
- **With all pods up the settings cost little.** Write p50 was 9.7 to 11.6 ms, about 0.6 to 0.7 ms higher with `wcf=2` than with `wcf=1` at each ordering. The three read settings had p50 of 21.0 to 27.8 ms, and their p95 values (59.0, 90.1, 141.0 ms) do not follow a pattern, so they are probably noise at 100 operations.
- **Search latency in the live system rose while the pod was down,** from 19 to 55 ms to 176 to 824 ms. Searches that did not fail over were also slow (359 to 824 ms for some), so the failover alone does not explain it, and the cause was not determined. The whole question took only about 0.8 s longer at the median (5.32 s to 6.15 s), because the LLM calls dominate.
- **The pod rejoined with its data.** After `make qdrant-up`, `qdrant-2` came back with its old disk, all 12 replicas were `Active` and the per-shard counts were identical to those before the test.
- **The shard tool reported the down pod's rows as `Active`** with blank point counts. It flagged the pod itself as down (`ConnectError`). The dashboard's view of the same moment was not checked.

## Limitations

- Each benchmark setting ran once, with 100 operations. The end-to-end comparison is 12 questions with a real LLM, one run each, so small differences are within normal variation.
- The pod was stopped by scaling the StatefulSet down, a clean stop, not an abrupt crash or a machine failure.
- Results apply to Qdrant v1.20.1 and this 6-shard, 2-replica layout.
- The time the pod took to rejoin and re-sync was not measured.
- The causes of the higher search latency and of the `wcf=2` results were not investigated.

## 2-minute demo script

On screen: the dashboard in Logical view with the Qdrant panel visible, and a terminal next to it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | The three Qdrant boxes with their shard chips. | "Every shard is stored on two of the three Qdrant pods. So we should be able to lose one pod and keep all the data." |
| 0:15 | Run `make qdrant-down`; `qdrant-2` turns red. | "I am stopping qdrant-2." |
| 0:30 | Chat: ask a new question. | "The answer still arrives. If a search picks the missing pod, it fails over to another one." |
| 0:50 | Run `make consistency-bench LABEL=one-down`, with the saved all-up table beside it. | "This benchmark tries different consistency settings. Left: all pods up. Right: one pod down." |
| 1:15 | Point at the one-down table. | "Reads with consistency 1 still work. Majority and all fail, 100 errors out of 100, because they need both replicas. Strong write ordering fails on 69 of 100. Weak and medium writes keep working." |
| 1:40 | Run `make qdrant-up`; the box turns back to normal. | "The pod comes back with its old disk, and all replicas are Active again. All 224,482 points are still there." |
| 1:55 | Close. | "The stronger the guarantee, the less it tolerates a missing replica. Our default read setting, 1, keeps working." |
