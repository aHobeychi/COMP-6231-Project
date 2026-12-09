# GCP region and quotas (A4)

Checked 2026-12-07 with `gcloud` on project `comp-6231-project` (billing account `01FDE8-AEC7E5-BB3ADE`, billing enabled). Compute Engine API enabled the same day so quotas could be read.

## Region

**`us-east1` (South Carolina), zone `us-east1-b`.** Chosen for cost: it is in the cheapest price tier and is the closest cheapest-tier region to the Supabase session pooler (AWS `us-east-1`, N. Virginia). `e2-standard-2` is available in `us-east1-b`, `-c` and `-d` (us-east1 has no zone `a`).

On-demand prices from the Cloud Billing Catalog API (USD, 2026-12-07), for 3 × e2-standard-2 + ~135 GB balanced PD:

| Region | 3 nodes $/hr | Balanced PD $/GB-mo | Always-on $/month |
|---|---|---|---|
| **us-east1** / us-central1 / us-west1 / us-east5 | **0.201** | **0.100** | **~160** |
| us-east4 (N. Virginia, closest to Supabase) | 0.226 | 0.110 | ~180 |

Not in this table: each node has an external IP (~$0.005/h each, ≈ $11/month for 3 while running), and the GKE management fee is covered by the free tier for one zonal cluster. Billing account type (free trial vs paid) and credit expiry are not visible to this account; `CPUS_ALL_REGIONS = 16` (a capped free trial would show 8), so treat the account as possibly paid until the billing owner confirms.

us-east4 ranks 11th of 38 regions. Trade-off: from us-east1 each Postgres round trip to Supabase is ~10–15 ms instead of ~1–2 ms; negligible next to LLM latency. The GKE management fee and its one-zonal-cluster free tier are the same in every region.

## Quotas (us-east1; us-east4 identical)

Need: 3 × e2-standard-2 = 6 vCPU (node upgrades replace one node at a time, `max_surge = 0`, so never more); 3 × 40 GB boot disks + 4 PVCs on `standard-rwo` (pd-balanced). PVCs requested at 4 Gi (Qdrant) and 3 Gi (dataset cache); measured on GKE (2026-12-09) they were created at exactly those sizes, not rounded up, so the total is 3 × 40 + 3 × 4 + 3 = 135 GB pd-balanced (counts as SSD). The "Required" column below is the card's threshold, with headroom over this need.

| Quota | Required | Limit | Usage | OK |
|---|---|---|---|---|
| `CPUS_ALL_REGIONS` (project) | ≥ 8 | 16 | 0 | ✅ |
| `CPUS` (us-east1) | ≥ 8 | 200 | 0 | ✅ |
| `E2_CPUS` (us-east1) | ≥ 8 | 24 | 0 | ✅ |
| `SSD_TOTAL_GB` (us-east1) | ≥ 250 | 300 | 0 | ✅ |
| `DISKS_TOTAL_GB` (us-east1) | — | 2458 | 0 | ✅ |
| `IN_USE_ADDRESSES` (us-east1) | ≥ 4 | 8 | 0 | ✅ |

Fallbacks: `us-east5` (same price; CPUS 100, E2_CPUS 24, SSD 300, addresses 8) or `us-east4` (closest to Supabase, ~11% dearer; same limits as us-east1).

## Still open

- **Trial credit balance and expiry date:** not visible to project-level billing access; the billing account admin must read it from Billing > Credits and record it on the DECISIONS card. Required: expiry after demo day.
- **Budget alerts (A1):** none visible from this account; the billing admin should confirm they exist.

## Reproduce

```bash
P=comp-6231-project
gcloud compute project-info describe --project=$P --format=json   # CPUS_ALL_REGIONS
gcloud compute regions describe us-east1 --project=$P --format=json # CPUS, E2_CPUS, SSD_TOTAL_GB, IN_USE_ADDRESSES
gcloud compute machine-types list --project=$P --filter='name=e2-standard-2 AND zone~^us-east1-'
# prices: Cloud Billing Catalog API, service 6F81-5844-456A (Compute Engine), SKUs
# "E2 Instance Core/Ram running in ..." and "Balanced PD Capacity ..."
```
