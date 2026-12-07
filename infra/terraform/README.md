# Terraform (GKE cloud step)

All cloud resources come from this folder, not Console clicks. One person (the
infra owner on the Trello DECISIONS card) writes and applies it.

| File | Ticket | What |
|---|---|---|
| `versions.tf` | T1 | Terraform ≥ 1.6, Google provider `~> 8.12` |
| `providers.tf` | T1 | Google provider; credentials from ADC (laptop) or Workload Identity (CI) |
| `variables.tf` | T1 | `project_id = comp-6231-project`, `region = us-east1`, `zone = us-east1-b` |
| `apis.tf` | T1 | Enables container, artifactregistry, compute, iam, storage (left on at destroy) |
| `backend.tf` | T1 | Remote state in `gs://comp-6231-project-tfstate` (bucket created by hand in T4) |
| `artifact_registry.tf` | T2 | Docker repo `wikibot` (to do) |
| `gke.tf` | T3 | Zonal cluster, 3 × e2-standard-2 node pool (to do) |

## Checks (no cloud changes)

```bash
cd infra/terraform
terraform fmt -check
terraform init -backend=false && terraform validate   # offline; works before T4
```

Read-only plan against the real project before the state bucket exists (run
in a scratch copy without `backend.tf`, so no state lands in the repo):

```bash
GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) terraform plan -lock=false
```

## After T4 (state bucket exists)

```bash
gcloud auth application-default login
terraform init        # connects to the GCS backend
terraform plan
terraform apply       # T5, infra owner only. Costs start when the cluster exists.
```

Region choice and quotas: `docs/evidence/gcp-quotas/quotas.md`.
