# Demo runbook

Before you start: stack deployed, data loaded, `make port-forward` running,
dashboard open at http://localhost:8080 in **Logical** view. Keep a terminal
next to the browser.

Layout: the live architecture fills the screen; the status bar (KPIs, ▶ Traffic,
☠ Kill mode, Logical/Physical) is at the bottom; Chat / Jobs / Events /
Resilience live in the floating panel on the right. Hide it with ⟩ or the `\`
key for a full-screen diagram (good on a projector); the bottom-right button
brings it back.

Tip: the crash demo is easier with the stub LLM (`make llm-mode MODE=stub`,
about 3 s per LLM call). Switch back with `make llm-mode MODE=openrouter`.

## 0. Tour (1 min)

Point at the diagram, top to bottom: browser → gateway → Redis (queue + cache)
→ worker pods → Qdrant pods with their shard chips. On the right, outside the
cluster: OpenRouter, Postgres (Supabase), Hugging Face. Toggle **Physical** to
show every pod inside its machine (kind node, or GCE VM on GKE), with one
Qdrant pod per node.

## 1. Data partitioning (feature 3)

```bash
make shards
```

Say: 6 shards × 2 replicas over 3 pods on 3 different nodes. The counts add up
to 224,482. On the dashboard, each Qdrant box shows its shard chips.

## 2. Distributed caching (feature 4)

In the Chat tab, ask "Who was Ada Lovelace?". Watch the dot go
client → gateway → queue → worker, then worker ↔ OpenRouter, worker → Qdrant
(fan-out to all pods), checkpoint dots → Postgres, and the answer back.
Ask the **same** question again: green "cache hit" dot, `cache` badge, a few ms.

## 3. Horizontal scaling (feature 1)

```bash
make demo-scale      # stub LLM, 60 questions at 1 worker then 3 workers
```

Watch worker boxes appear (Pending → ContainerCreating → Running) and all of
them stay busy in the second run. The script prints the comparison table.
Optional: `make scale-workers N=5`, then back to 3.

## 4. Fault tolerance (feature 2), with kill mode

The showpiece. Everything happens in the dashboard; no terminal needed.

1. Click **▶ Traffic** (a question every 2 s, cache bypassed, so workers are
   always busy), then **☠ Kill mode**. The right panel switches to
   **Resilience**: a scoreboard (kills, recovered, jobs rescued, jobs lost,
   answers served during incidents) and one card per incident.
2. **Kill a busy worker**: click a worker box that shows a question, read the
   popover out loud, press 💥 Kill. Then narrate the card as it fills in:
   killed mid-step → Kubernetes starts a replacement → the job's lease expires
   (~10 s) → another worker re-claims it → resumes at the same step from the
   Postgres checkpoint → answer delivered, no work lost.
3. **Kill a Qdrant pod**: answers keep coming (every shard has a second copy);
   the StatefulSet restarts it with the same disk and the shards re-sync.
4. **Fail a machine** (⚡ worker2 in the kill bar at the top, or click a machine
   box in **Physical** view): the node is cordoned and all its pods die at once.
   Workers/gateway move to the other machines; the Qdrant pod stays *Pending*
   (on kind its disk lives on the dead machine; on GKE the disk could move, but
   the one-Qdrant-per-machine rule leaves no free machine); searches fail over. Press
   ↺ (restore): Qdrant comes back and re-syncs. Point out that Kubernetes does not
   move the workers back: it doesn't rebalance running pods.
5. Optional: kill the **gateway**. New questions fail for a few seconds
   (Traffic shows "N failed"), queued ones are still answered.

Shift-click skips the confirm popover. Redis, the dashboard and the toolbox
are protected: clicking Redis explains why it is a single point of failure
(one replica, no persistence), which is an honest limitation to mention.
Kill mode is deployed on kind and GKE (chaos component in both overlays). On
GKE open the dashboard only through `make port-forward`; it has no login, so
it must not get a public IP. If that ever changes, set `CHAOS_TOKEN` first.

Cost note: Traffic with the OpenRouter LLM costs about $0.01 per minute.
For long rehearsals use `make llm-mode MODE=stub`.

### Terminal version (fallback)

1. Ask a new question (or tick "bypass cache").
2. When a worker box shows step `check` or `answer`:
   ```bash
   make kill-worker            # SIGKILLs the busiest worker
   ```
3. The box turns red and disappears. The job chip in Redis "claimed" turns red
   (idle). After about 10 s another worker re-claims it: "reclaimed from …"
   dot, then "resume @ <step>" from Postgres. The answer arrives with the
   `resumed after crash` badge. The Jobs tab waterfall shows the crashed span in red.
4. Kubernetes starts a replacement pod (a new box appears).

## 5. Replication and consistency (feature 5)

```bash
make consistency-bench LABEL=all-up
make qdrant-down                       # qdrant-2 gone, its disk kept
```

The `qdrant-2` box turns red. Ask a question: it still gets answered, because
`qdrant-0/1` hold a replica of every shard.

```bash
make consistency-bench LABEL=one-down  # compare with the all-up table
make qdrant-up                         # qdrant-2 rejoins, chips go back to Active
make shards
```

Report what the tables actually show (latency per setting, which settings
error with a node down), not what we expected.

## Teaching tools (use any time)

- **Agent view** (bottom bar: Logical · Physical · **Agent**): a close-up of the
  LangGraph agent for one question, with the chat docked on the left. It shows
  START → rewrite → search → check → answer → END (plus the retry loop), each
  node's live output (query, top passages with scores, score vs the 0.80
  threshold, the answer), the external call each node makes, the graph State
  filling in, and the chain of checkpoints in Postgres with a "resume rule"
  that says what a crash right now would do. It follows the question you just
  asked; the picker at the top right pins any job. Best demo: Agent view +
  ¼× speed + kill the worker running the job (switch to Logical, ☠, click it)
  then come back to see "↻ resumed".
- **Speed** (1× · ½× · ¼×): real slow motion. Workers and the gateway pause
  1.5 s / 3.5 s at every step (the Redis key `demo:slowmo`), the animations
  slow down to match, and a narrator explains each step of one question at a
  time. Set it back to 1× before benchmarks: it slows the whole system.
- **Cache tab**: what Redis actually holds (keyspace summary: cache, results,
  queue and event streams, heartbeats, memory) and every cached answer with its
  age, expiry and stored answer. Click the answer-cache card in the diagram to
  open it. **evict** deletes one entry: ask that question again to show a miss.

## Reset between rehearsals

Stop ▶ Traffic, set speed back to 1× and press ↺ restore all in the kill bar first, then:

```bash
make cache-clear
make llm-mode MODE=openrouter
make scale-workers N=3
make qdrant-up
```
