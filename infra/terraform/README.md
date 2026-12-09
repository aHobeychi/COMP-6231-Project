# Terraform (GKE cloud step)

All cloud resources come from this folder, not Console clicks. One person (the
infra owner on the Trello DECISIONS card) writes and applies it.

| File | Ticket | What |
|---|---|---|
| `versions.tf` | T1 | Terraform ≥ 1.6, Google provider `~> 8.12`; lock file has checksums for linux_amd64 (CI), darwin_arm64 and darwin_amd64 |
| `providers.tf` | T1 | Google provider; credentials from ADC (laptop) or Workload Identity (CI) |
| `variables.tf` | T1, T3 | `project_id = comp-6231-project`, `region = us-east1`, `zone = us-east1-b`, `cluster_name = wikibot`, `node_count = 3` (size at creation, 0–3), `min_master_version = 1.36`, `maintenance_freezes` (demo no-upgrade windows) |
| `apis.tf` | T1 | Enables container, artifactregistry, compute, iam, storage, cloudresourcemanager, iamcredentials, sts (left on at destroy) |
| `backend.tf` | T1 | Remote state in `gs://comp-6231-project-tfstate` (created in T4: us-east1, versioning, public access prevention) |
| `artifact_registry.tf` | T2 | Docker repo `wikibot` in us-east1 |
| `gke.tf` | T3, T5 | Zonal cluster `wikibot` (no default pool, GKE ≥ 1.36, REGULAR release channel because new customers can't use "no channel"; a `NO_MINOR_OR_NODE_UPGRADES` exclusion until end of support stops node and minor upgrades, control-plane patches only at weekends and never in `maintenance_freezes`; `deletion_protection = false`); pool `primary` of 3 × e2-standard-2, 40 GB pd-balanced, auto-upgrade on (required by the channel, held back by the exclusion), auto-repair on, upgrades replace one node at a time (no surge node); node service account `gke-nodes` with `container.defaultNodeServiceAccount` and Artifact Registry reader on the `wikibot` repo only |
| `outputs.tf` | T2, T3 | `image_repo` (`us-east1-docker.pkg.dev/comp-6231-project/wikibot/wikibot`), `get_credentials` command, cluster name/zone; C1: `github_wif_provider`, `github_plan_service_account`, `github_deploy_service_account` |
| `github_oidc.tf` | C1 | Keyless login from GitHub Actions (Workload Identity Federation): pool `github`, provider `github-actions` accepting only this repo's tokens (repository ID `1466989814`); `tf-plan` (Viewer, Security Reviewer, state read; any branch) and `terraform-deployer` (container, artifactregistry, service account admin/user, WIF pool admin, project IAM admin, service usage admin, state bucket admin; **main branch only**) |

## Before the first apply (T5)

```bash
gcloud config set project comp-6231-project
gcloud auth application-default login
gcloud auth application-default set-quota-project comp-6231-project
gcloud components install gke-gcloud-auth-plugin   # for kubectl (K1)

cd infra/terraform
terraform init
# 1. APIs first: newly enabled APIs take a minute to propagate.
terraform apply -target=google_project_service.apis
# 2. Check GKE offers >= 1.36 without a release channel in our zone.
gcloud container get-server-config --zone us-east1-b --format='yaml(defaultClusterVersion,validMasterVersions)'
# 3. Everything else. Costs start here (~$0.20/h for 3 nodes + disks + 3 node IPs).
terraform apply
```

First apply (T5, 2026-12-07): default was 1.36.4-gke.2377003 and the cluster came up on 1.36.6-gke.1146000. If 1.36 is not offered, set `min_master_version` to an offered version and put
back `initial_node_count = 1` + `remove_default_node_pool = true` in `gke.tf`
(deprecated but works on older versions).

## GitHub Actions login (C1)

Workflows log in with `google-github-actions/auth@v3` using repository variables (not secrets; none is secret):
`GCP_WIF_PROVIDER`, `GCP_PLAN_SA`, `GCP_DEPLOY_SA`, `GCP_PROJECT_ID`, set from the outputs above. A job needs
`permissions: id-token: write`. `tf-plan` works from any branch of this repo; `terraform-deployer` only from `main`
(other branches get `403 iam.serviceAccounts.getAccessToken`). Test: `gh workflow run gcp-auth-check.yml`.
`terraform-deployer` can grant project permissions, so it is close to Owner: review workflow changes on `main`.

## Plan on pull requests, apply from GitHub (C2, C3)

- **terraform-plan** (`.github/workflows/terraform-plan.yml`) runs on every pull request touching `infra/terraform/**`:
  `fmt -check`, `validate`, then a read-only plan as `tf-plan` (no state lock). The plan is posted as a PR comment and
  updated on each push. Nothing is applied.
- **terraform-apply** (`.github/workflows/terraform-apply.yml`) is manual only, in two steps, from `main`:
  1. Actions → terraform-apply → Run workflow with `plan_run_id` empty (or `gh workflow run terraform-apply.yml --ref main`).
     The run summary shows the plan; with no changes it stops there.
  2. An approver listed in the repository variable `TF_APPLY_APPROVERS` reads that plan and runs the workflow again with
     `plan_run_id` = the plan run's ID (`gh workflow run terraform-apply.yml --ref main -f plan_run_id=<id>`). It applies
     exactly the saved plan as `terraform-deployer`, and refuses if the plan was made for another commit or the state changed.

  GitHub's "required reviewers" for environments is not available for private repositories on the free plan, so the second
  run is the approval. Applying from a laptop still works the same way as before; do not run both at once.

## Pause / resume

Terraform ignores node-count changes after creation, so a plain
`terraform apply` never brings paused nodes back:

```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 0 --zone us-east1-b --project comp-6231-project   # pause
gcloud container clusters resize wikibot --node-pool primary --num-nodes 3 --zone us-east1-b --project comp-6231-project   # resume
```

C4 wraps these in a workflow. Paused, the disks (boot disks go, PVC disks stay)
and the control plane remain; only the VMs stop billing.

## Demo freeze

Add the demo and rehearsal days so GKE never upgrades during them:

```hcl
# terraform.tfvars
maintenance_freezes = [
  { name = "demo", start_time = "2026-12-14T00:00:00Z", end_time = "2026-12-16T00:00:00Z" },
]
```

## Checks (no cloud changes)

```bash
terraform fmt -check
terraform init -backend=false && terraform validate   # offline
GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) terraform plan   # read-only, via the GCS backend
```

Region choice and quotas: `docs/evidence/gcp-quotas/quotas.md`.
