# Run the demo on Google Cloud (GKE)

The app and the data are **already deployed** on GKE. When nobody uses it, the
cluster is paused at 0 machines to save money. Running the demo means three steps:
**start the cluster → open the dashboard → stop the cluster.**

| | |
|---|---|
| Project | `comp-6231-project` |
| Cluster | `wikibot` (zone `us-east1-b`) |
| Cost while running | about **$0.25 per hour** |
| Cost while paused | only the disks (a few cents a day) |

> ⚠️ **Never leave the cluster running overnight.** Always do step 4 when you're done.

---

## 1. Set up your laptop (one time)

You need access to the `comp-6231-project` GCP project.

```bash
brew install --cask google-cloud-sdk
brew install kubectl
gcloud components install gke-gcloud-auth-plugin

gcloud auth login
gcloud config set project comp-6231-project
make gke-credentials
```

Add this line to your `~/.zshrc` so `kubectl` can find the GKE login plugin:

```bash
export PATH="$(brew --prefix)/share/google-cloud-sdk/bin:$PATH"
```

## 2. Start the cluster (about 3 minutes)

Pick **one** option.

**Option A: GitHub (easiest).** In the repo on GitHub, go to **Actions → gke-power → Run workflow**,
choose `action = resume`, and run it. Or from a terminal:

```bash
gh workflow run gke-power.yml --ref main -f action=resume
```

Wait for the run to turn green. Then point `kubectl` at GKE:

```bash
kubectl config use-context gke_comp-6231-project_us-east1-b_wikibot
```

**Option B: from your laptop.**

```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 3 \
  --zone us-east1-b --project comp-6231-project --quiet
kubectl config use-context gke_comp-6231-project_us-east1-b_wikibot
kubectl wait --for=condition=Ready node --all --timeout=10m
kubectl -n wikibot rollout status sts/qdrant --timeout=10m
kubectl -n wikibot rollout status deploy/worker --timeout=10m
```

**Then, for both options,** check the database:

```bash
make check-db
```

If it fails, the Supabase project is paused (this happens after 7 idle days). Restore it in the
Supabase dashboard, then run:

```bash
kubectl -n wikibot rollout restart deploy/worker
```

## 3. Open the dashboard

The cluster has no public address, so you connect through `kubectl`:

```bash
make port-forward
```

Leave that running, then open:

| What | Where |
|---|---|
| Dashboard | http://localhost:8080 |
| Gateway API | http://localhost:8000 |

Things to try in the dashboard:

- **Chat tab:** ask a question, e.g. "Who was Ada Lovelace?". Ask it again to see a cache hit.
- **▶ Traffic:** sends a steady stream of questions.
- **☠ Kill mode:** click a worker, a Qdrant pod, or (in **Physical** view) a whole machine to crash it. **↺ restore all** brings machines back.

The full demo script is in [`docs/demo-runbook.md`](docs/demo-runbook.md).

> **Saving money:** Traffic uses the real LLM (about $0.01 per minute). For long
> sessions run `make llm-mode MODE=stub`, and switch back with `make llm-mode MODE=openrouter`.

## 4. Stop the cluster (about 1 minute)

First press **Ctrl-C** to stop `make port-forward`. Then pick **one** option.

**Option A: GitHub.**

```bash
gh workflow run gke-power.yml --ref main -f action=pause
```

**Option B: from your laptop.**

```bash
gcloud container clusters resize wikibot --node-pool primary --num-nodes 0 \
  --zone us-east1-b --project comp-6231-project --quiet
```

**Check it's really stopped.** This should print nothing:

```bash
gcloud compute instances list --project comp-6231-project
```

Then switch `kubectl` back to your local cluster:

```bash
kubectl config use-context kind-wikibot
```

The data stays on its disks, so the next start has all 224,482 passages.

---

## If something goes wrong

| Problem | Fix |
|---|---|
| `gke-gcloud-auth-plugin not found` | `gcloud components install gke-gcloud-auth-plugin`, and add the `PATH` line from step 1 |
| Workers keep restarting | Supabase is paused. Restore it, then `kubectl -n wikibot rollout restart deploy/worker` |
| GitHub workflow fails with `403` | Run it from the `main` branch |
| Dashboard won't load | Make sure `make port-forward` is still running, and that you're on the GKE context (`kubectl config current-context`) |

## More detail

- Pause, resume and full teardown: [`docs/pause-resume-teardown-runbook.md`](docs/pause-resume-teardown-runbook.md)
- Redeploying after a code change: the "Redeploying" section of [`README.md`](README.md)
- GCP commands cheat sheet: [`docs/gcp-cheatsheet.md`](docs/gcp-cheatsheet.md)
