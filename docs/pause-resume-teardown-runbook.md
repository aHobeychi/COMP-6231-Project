# Runbook: pause, resume and tear down the GKE cluster

Project `comp-6231-project` · cluster `wikibot` · zone `us-east1-b` · node pool `primary` · namespace `wikibot`.

| State | Nodes | Cost | Data |
|---|---|---|---|
| Running | 3 | about $0.25/h | all 224,482 passages |
| **Paused** (normal resting state) | 0 | only the ~15 GB of disks | kept (PVC disks stay) |
| Destroyed | none | nothing | **may be lost**, rebuild needed |

**Never leave the cluster running overnight.** Pause it when you are done.

There are two ways to do everything below: the **GitHub workflow** (`gke-power`, C4) or **commands from a laptop**. Use the workflow by default. Use the commands if GitHub Actions is down or you need to see the output live.

---

## 1. Resume (about 3 minutes)

### Option A: GitHub workflow
Actions -> **gke-power** -> Run workflow -> `action = resume`, or:
```bash
gh workflow run gke-power.yml --ref main -f action=resume
```
The job resizes the pool to 3 nodes, then waits for the nodes, Qdrant and the workers. Green means the app is ready.

### Option B: laptop
```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 3 \
  --zone us-east1-b --project comp-6231-project --quiet
kubectl config use-context gke_comp-6231-project_us-east1-b_wikibot
kubectl wait --for=condition=Ready node --all --timeout=10m
kubectl -n wikibot rollout status sts/qdrant --timeout=10m
kubectl -n wikibot rollout status deploy/worker --timeout=10m
make check-db
```

### Check it worked
```bash
kubectl -n wikibot get pods          # all Running and Ready
make check-db                        # Supabase reachable from inside the cluster
make port-forward                    # dashboard http://localhost:8080, API :8000
```
Run `make check-db` after every resume. The Supabase free plan pauses after 7 idle days, and the workers then crash-loop on startup. If it fails, unpause the Supabase project and run `kubectl -n wikibot rollout restart deploy/worker`.

---

## 2. Pause (about 1 minute)

Stop the port-forward first (Ctrl-C).

### Option A: GitHub workflow
```bash
gh workflow run gke-power.yml --ref main -f action=pause
```

### Option B: laptop
```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 0 \
  --zone us-east1-b --project comp-6231-project --quiet
```

### Check it worked
```bash
gcloud container clusters describe wikibot --zone us-east1-b --project comp-6231-project \
  --format='value(status,currentNodeCount)'      # RUNNING   0
gcloud compute instances list --project comp-6231-project   # should list nothing
kubectl config use-context kind-wikibot          # back to local
```
Paused means the VMs stop billing. The control plane and the PVC disks (3 x 4 GB Qdrant, 3 GB dataset cache) stay, so the next resume has all the data.

---

## 3. Tear down (destroy the cluster)

Only do this when the team agrees, for example after the final demo. It deletes the cluster and its node pool.

### Option A: GitHub workflow
Only people in `TF_APPLY_APPROVERS` can run it, and only from `main`:
```bash
gh workflow run gke-power.yml --ref main -f action=destroy -f confirm="destroy wikibot"
```
It plans the destroy, then applies exactly that plan. The service accounts and Workload Identity setup stay, so GitHub can still rebuild.

### Option B: laptop
```bash
cd infra/terraform
gcloud auth application-default login
terraform init
terraform destroy -target=google_container_cluster.wikibot
```

### After a destroy
- Check for leftover disks, which keep billing: `gcloud compute disks list --project comp-6231-project`. Delete the unused Qdrant and dataset disks if you are not rebuilding.
- The Artifact Registry repo and the Terraform state bucket are not touched.

### Rebuild after a destroy
1. Run **terraform-apply** with no input (plan), read the plan, then run it again with `plan_run_id` (apply). See `infra/terraform/README.md`.
2. `make gke-credentials`
3. Commit, then `make cloud-deploy`
4. `make cloud-load` (reloads the 224,482 passages, skipped if already complete)

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Workers crash-loop after resume | Supabase paused, or wrong `DATABASE_URL` | Unpause Supabase, then `kubectl -n wikibot rollout restart deploy/worker` |
| `kubectl` says `gke-gcloud-auth-plugin` not found | Plugin missing | `gcloud components install gke-gcloud-auth-plugin` |
| Workflow fails with `403 getAccessToken` | Run is not on `main` | Run it from `main` |
| `destroy` refused | You are not in `TF_APPLY_APPROVERS`, or the confirmation text is wrong | Ask an approver, type `destroy wikibot` exactly |
| `terraform apply` does not bring nodes back | Terraform ignores node-count changes after creation | Use resume (`resize`), not `terraform apply` |

---

## Test log

Fill this in when you run each procedure. Keep the run link or a screenshot as evidence.

| Date | Procedure | Method | Result | Time taken | Evidence |
|---|---|---|---|---|---|
| | Resume | workflow | | | |
| | Pause | workflow | | | |
| | Resume | laptop | | | |
| | Pause | laptop | | | |
| | Destroy and rebuild | (optional, with team approval) | | | |
