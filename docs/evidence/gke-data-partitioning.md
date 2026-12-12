# Data partitioning on GKE

## Claim

The Wikipedia collection is split into 6 shards, each stored as 2 replicas on different Qdrant pods, spread over 3 pods that run on 3 different machines. The point counts of the six shards add up to 224,482, the size of the dataset. All 12 shard replicas were `Active`.

## Method

- **Environment:** GKE cluster `wikibot`, 3 x e2-standard-2 nodes, zone us-east1-b, Qdrant v1.20.1 as a 3-pod StatefulSet (`qdrant-0`, `qdrant-1`, `qdrant-2`), checked on 2026-12-12 with all pods up.
- **Layout:** `make shards` runs `wikibot.tools.shards` in the toolbox pod. It asks each Qdrant pod for its view of the collection and prints one row per shard replica: shard, pod, state and point count.
- **Placement:** `kubectl get pods -l app=qdrant -o wide` lists the node of each Qdrant pod.
- **Settings:** the collection's configuration was read from `GET /collections/wikipedia` on `qdrant-0`.

## Results

### Collection settings

| Setting | Value |
|---|---|
| Points | 224,482 |
| Vector size | 384 |
| Distance | Cosine |
| `shard_number` | 6 |
| `replication_factor` | 2 |
| `write_consistency_factor` | 1 |
| Payload on disk | true |

### Shard layout (`make shards`)

| Shard | Replica 1 | Replica 2 | State | Points |
|---|---|---|---|---|
| 0 | `qdrant-1` | `qdrant-2` | Active, Active | 37,157 |
| 1 | `qdrant-0` | `qdrant-2` | Active, Active | 35,132 |
| 2 | `qdrant-0` | `qdrant-1` | Active, Active | 30,724 |
| 3 | `qdrant-1` | `qdrant-2` | Active, Active | 38,954 |
| 4 | `qdrant-0` | `qdrant-2` | Active, Active | 38,683 |
| 5 | `qdrant-0` | `qdrant-1` | Active, Active | 43,832 |
| **Total (one replica per shard)** | | | | **224,482** |

The tool reported `pods down: none` and `distinct points (one replica per shard): 224482`.

### Pod and node placement

| Pod | Node | Shards held | Replica points held |
|---|---|---|---|
| `qdrant-0` | `gke-wikibot-primary-84cb0528-g4rx` | 1, 2, 4, 5 | 148,371 |
| `qdrant-1` | `gke-wikibot-primary-84cb0528-lptx` | 0, 2, 3, 5 | 150,667 |
| `qdrant-2` | `gke-wikibot-primary-84cb0528-8mkq` | 0, 1, 3, 4 | 149,926 |

The "shards held" and "replica points held" columns are calculated from the layout table. The three pod totals add up to 448,964, which is 2 x 224,482.

## Findings

- **6 shards x 2 replicas, as configured.** There are 12 shard replicas, and all 12 were `Active`.
- **The two copies of every shard are on different pods,** and each pod runs on its own node, so the two copies of a shard are never on the same machine.
- **The load is balanced across pods.** Each pod holds 4 of the 6 shards, with 148,371 to 150,667 replica points per pod.
- **The shards are not equal in size.** They range from 30,724 to 43,832 points, against a mean of about 37,414. Points are assigned to shards by hash, so some variation is expected.
- **Every shard has a copy on at least two pods, so any single pod can be lost without losing a shard.** This follows from the layout. Taking a pod down was not tested here.
- **The counts agree three ways:** the collection reports 224,482 points, `make shards` sums to 224,482 with one replica per shard, and the pod totals sum to twice that.
- **Searches rotated across the pods.** In the worker logs during the scaling benchmark, search requests went to `qdrant-0`, `qdrant-1` and `qdrant-2` in turn.

## Limitations

- The layout was checked once, with all pods up. Behaviour with a pod or machine down belongs to the replication and consistency feature and was not tested here.
- Shard sizes were observed, not tuned. The size spread is a property of the sharding, and the report does not claim a more even split.

## 2-minute demo script

On screen: the dashboard in Logical view, with a terminal next to it.

| Time | On screen | Say |
|---|---|---|
| 0:00 | The three Qdrant boxes with their shard chips. | "The Wikipedia collection is split into 6 shards, and every shard is stored twice. Each Qdrant box shows the shards it holds." |
| 0:25 | Run `make shards`. | "This asks every Qdrant pod what it holds. Twelve rows: 6 shards, 2 replicas each, all Active." |
| 0:50 | Point at one shard in the table. | "Take shard 0: one copy on qdrant-1, one on qdrant-2. The two copies are always on different pods." |
| 1:15 | The distinct points line. | "Counting each shard once, the points add up to 224,482, which is the whole dataset." |
| 1:35 | Physical view. | "Each Qdrant pod runs on its own machine, so the two copies of a shard are on different machines." |
| 1:50 | Close. | "Shard sizes range from about 31,000 to 44,000 points because points are assigned by hash. What happens when a pod goes down is covered in the replication demo." |
