# Run the demo locally (Docker)

This runs the whole WikiBot system on your laptop. It uses **kind**, which runs a
small Kubernetes cluster (1 control plane + 3 nodes) inside Docker. It's the same
setup we use on GKE, just running on your machine.

---

## 1. Install what you need (one time)

| What | How |
|---|---|
| Docker Desktop | https://www.docker.com/products/docker-desktop |
| kind, kubectl, helm | `brew install kind kubectl helm` |

In Docker Desktop, open **Settings → Resources** and set:

- **Memory:** 10–12 GB
- **CPUs:** 6
- **Disk:** at least 15 GB free

## 2. Create your `.env` file (one time)

```bash
cp .env.example .env
```

Open `.env` and fill in:

| Key | Value |
|---|---|
| `OPENROUTER_API_KEY` | Your OpenRouter API key |
| `OPENROUTER_MODEL` | Leave it as `deepseek/deepseek-chat` (or pick another cheap model) |
| `DATABASE_URL` | The Supabase **session pooler** connection string (port 5432) |

Use plain `KEY=value` lines: no quotes, no comments on the same line.

> **No Supabase?** Run `make local-db` and set
> `DATABASE_URL=postgresql://postgres:postgres@wikibot-pg:5432/postgres`.
> Run it after step 3, because it needs the `kind` Docker network, which is created with the cluster.

## 3. Start everything

```bash
make run
```

That's it. This one command:

1. Starts Docker Desktop if it isn't running
2. Creates the cluster, or restarts it if it was stopped
3. Builds the app image
4. Deploys Qdrant (3 pods), Redis, the workers, the gateway and the dashboard
5. Loads the Wikipedia data, **first run only** (downloads 935 MB, takes a few minutes)
6. Opens the dashboard in your browser

You can run `make run` again at any time. It only does the steps that are missing.

## 4. Use the demo

| What | Where |
|---|---|
| Dashboard | http://localhost:8080 |
| Gateway API | http://localhost:8000 |

Things to try in the dashboard:

- **Chat tab:** ask a question, e.g. "Who was Ada Lovelace?". Ask it again to see a cache hit.
- **▶ Traffic:** sends a steady stream of questions.
- **☠ Kill mode:** click a worker or Qdrant pod to crash it and watch the system recover.
- **Logical / Physical / Agent:** different views of the system.

The full demo script is in [`docs/demo-runbook.md`](docs/demo-runbook.md).

> **Saving money:** Traffic uses the real LLM (about $0.01 per minute). For long
> sessions, switch to the fake LLM with `make llm-mode MODE=stub`, and switch back with
> `make llm-mode MODE=openrouter`.

## 5. Stop

1. Press **Ctrl-C** in the terminal running `make run`. This only closes the dashboard connection; the cluster keeps running.
2. Pause the cluster to free up memory:

   ```bash
   make stop
   ```

Your data is kept. Next time, `make run` resumes in about a minute.

To **delete everything** (cluster and data):

```bash
make cluster-down
```

---

## Useful commands

| Command | What it does |
|---|---|
| `make status` | Lists the pods and the node each one runs on |
| `make check-db` | Checks that the database is reachable |
| `make smoke` | Runs a test search ("Eiffel Tower" should come first) |
| `make logs` | Follows the worker logs |
| `make port-forward` | Reopens the dashboard if you closed it |
| `make dev` | Rebuilds after a code change in `app/` |
| `make help` | Lists every command |

## If something goes wrong

| Problem | Fix |
|---|---|
| `missing .env` | Do step 2 |
| `X is not installed` | `brew install X` |
| Workers keep restarting | The database is unreachable. Supabase free projects pause after 7 idle days: restore it in the Supabase dashboard, then run `make run` again |
| Pods stuck in `Pending` or the machine is slow | Give Docker more memory (step 1) |
| Dashboard won't load | Run `make port-forward` and reopen http://localhost:8080 |
| `refusing: kubectl context is ...` | You are pointed at the GKE cluster. Run `kubectl config use-context kind-wikibot` |
