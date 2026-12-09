# Dashboard and kill mode on GKE (K8)

Date: 2026-12-09, image `wikibot:915933f`, cluster resumed 14:37–14:49 UTC.
Access: `make port-forward` → http://localhost:8080 (no public IP). Kill mode: chaos component in the gke
overlay, `CHAOS_ENABLED=true`, no token (port-forward only; see `infra/k8s/components/chaos`).
Screenshot of the Physical view: `gke-k8-physical-view.jpg`.

Data survived pause and resume: 224,482 points after the resume.

| Test (PRD §5.8.4) | Result |
|---|---|
| Physical view | 3 GKE VMs (`gke-wikibot-primary-…`), one Qdrant pod on each |
| 1. scale workers 3 → 5 → 1 → 3 | 2 new worker boxes in the state API 0.2 s after `kubectl scale`, ContainerCreating → Running; scaled-down pods shown as Gone, then removed |
| Kill a busy worker (kill mode) | killed at step `search` via `POST /api/chaos/pod`; another worker finished the job, `resumed=True`, 5 sources |
| Protected pods | killing Redis returns 409 "redis is protected in kill mode" |
| 3. Qdrant at 2 pods (`make qdrant-down`) | qdrant-2 shown down; question answered with 5 sources. Shard replicas on qdrant-2 stay `Active` in Qdrant's own report (see note) |
| Kill a Qdrant pod (kill mode) | qdrant-1 killed; question answered with 5 sources; pod restarted with its disk, all replicas Active |
| Fail a machine (kill mode) | node cordoned; gateway, worker, qdrant-2 killed together; gateway and worker rescheduled, qdrant-2 Pending (anti-affinity); question answered in 5.5 s; restore → qdrant-2 back, 224,482 points |
| 6. kill the dashboard pod | in-flight question answered normally; new pod ready in 8.4 s; `make port-forward` served again 2.4 s later; full state (3 nodes, 10 pods, 6 shards) 0.2 s after reconnect |
| RBAC | no forbidden/error lines in the dashboard log |

Note on "Dead" shard chips (criterion 3): the dashboard shows the state Qdrant reports. Qdrant marks a
replica `Dead` only after a write to it fails; with no writes while a pod is down, its replicas stay `Active`
in `/collections/<name>/cluster`. The pod box turns red and searches keep working.
