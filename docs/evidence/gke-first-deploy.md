# First deployment on GKE (K1, K4–K7)

Date: 2026-12-09, cluster `wikibot` in us-east1-b (3 × e2-standard-2, GKE 1.36.6-gke.1146000), image
`us-east1-docker.pkg.dev/comp-6231-project/wikibot/wikibot:e2cf8ef` (same digest as `550a583`, `sha256:8eb90432…bc1`).
Commands: `make gke-credentials`, `make cloud-deploy`, `make cloud-load`, then `make smoke`, `make shards`, `make check-db` on the GKE context.

| Step | Result |
|---|---|
| Resume 0 → 3 nodes | all 3 Ready in a few minutes; `kubectl auth can-i '*' '*'` = yes (project Owner) |
| `make cloud-deploy` | 2 min 9 s: secrets, Qdrant (chart 1.20.1), Redis, 3 workers, gateway, dashboard, toolbox; 0 restarts |
| Qdrant | qdrant-0/1/2 on 3 different VMs; 3 raft peers with a leader; PVCs `standard-rwo`, 4 Gi each, Bound |
| Requests per node | CPU 1040–1126m of 1930m (53–58 %), memory 2.8–3.0 GB of 6.3 GB (43–46 %) |
| `make check-db` | Supabase session pooler OK, 200 ms connect+query |
| `make cloud-load` | 224,482 rows read, collection has 224,482 points, 185 s (download included) |
| `make smoke` | Eiffel Tower first (0.904) |
| Question "Who was Ada Lovelace?" | answered by a worker on another node in 6.2 s with sources (Ada Lovelace among top 3); the repeat came from the cache in 0.78 ms |
| Dashboard | HTTP 200 through `kubectl port-forward`; no RBAC errors in its log |

Shard placement (`make shards`):

```
shard  pod          state           points
    0  qdrant-1     Active           37157
    0  qdrant-2     Active           37157
    1  qdrant-0     Active           35132
    1  qdrant-2     Active           35132
    2  qdrant-0     Active           30724
    2  qdrant-1     Active           30724
    3  qdrant-1     Active           38954
    3  qdrant-2     Active           38954
    4  qdrant-0     Active           38683
    4  qdrant-2     Active           38683
    5  qdrant-0     Active           43832
    5  qdrant-1     Active           43832
distinct points (one replica per shard): 224482
```

Disks: 3 × 40 GB boot (deleted with the nodes on pause) + 3 × 4 GB Qdrant + 3 GB dataset cache (kept while paused).

Notes:
- kubectl needs `gke-gcloud-auth-plugin` on PATH; with Homebrew's gcloud it is in `$(brew --prefix)/share/google-cloud-sdk/bin`.
- The first question, asked while the collection was being created, reported `attempts: 2` and no sources; later questions took 1 attempt.
