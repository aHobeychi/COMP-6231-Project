# GCP cheat sheet: WikiBot

Project `comp-6231-project` · cluster `wikibot` · zone `us-east1-b` · node pool `primary` · namespace `wikibot`.
Costs about $0.25/h while running. Never leave it on overnight.

## Sign in (once per laptop)
```
gcloud auth login            # add --no-launch-browser on WSL
gcloud config set project comp-6231-project
gcloud container clusters get-credentials wikibot --zone us-east1-b
```
GKE context: `gke_comp-6231-project_us-east1-b_wikibot`. Local context: `kind-wikibot`.

## Start (about 3 min)
```
gcloud container clusters resize wikibot --node-pool primary --num-nodes 3 --zone us-east1-b --quiet
kubectl wait --for=condition=Ready node --all --timeout=10m
make check-db                # Supabase pauses after 7 idle days
make port-forward            # dashboard http://localhost:8080, API :8000
```

## Stop (Ctrl-C the port-forward first)
```
gcloud container clusters resize wikibot --node-pool primary --num-nodes 0 --zone us-east1-b --quiet
gcloud compute instances list    # should list nothing
```

## Everyday kubectl
```
kubectl config use-context <name>
kubectl -n wikibot get pods -o wide
kubectl -n wikibot logs deploy/worker --tail=50
kubectl -n wikibot describe pod <pod>
```

## Gotchas
- Pausing keeps the data disks, so all 224,482 passages are still there on restart.
- `cloud-*` make targets refuse to run on a `-dirty` image tag, so commit first.
- Windows: run `make` from WSL2 or Linux, not PowerShell.
- If scripts fail with `$'bash\r'`, they have CRLF line endings. Fix with
  `find . -name "*.sh" -not -path "./.git/*" -exec sed -i 's/\r$//' {} +`