# Fault tolerance on GKE

## Claim

If a worker pod is force-killed in the middle of a question, a different worker finishes the same job from the last checkpointed step, and no work is lost. In three force-kills on GKE, a different, already-running worker re-claimed the job each time, resumed it from the Postgres checkpoint about 13 to 15 seconds after the kill, and the job completed.

## Method

- **Environment:** GKE cluster `wikibot`, 3 x e2-standard-2 nodes, zone us-east1-b, 3 worker pods, stub LLM.
- **Load:** the dashboard's Traffic mode was on (a new question every 2 s, cache bypassed), so workers were always busy.
- **Kill:** `make kill-worker` finds the worker that has a job in flight and force-deletes its pod with grace period 0 (a SIGKILL, not a graceful stop). The other two workers kept running. The clock time was printed just before each kill.
- **Evidence:** every job step is written to the Redis stream `events`. For each kill, the `job_claimed`, `job_resumed` and `job_done` events of the affected job were read from that stream.

## Results

Times are local (UTC-5). The seconds are measured from the clock time printed before the kill, so they may be about one second too long.

| Kill | Killed pod | Time of kill | Job | Question | Pod that took over | Resumed from | Resumed at | Seconds after kill | Job done |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `worker-775569bccb-tt9gl` | 11 Dec 17:12:00 | `c36d1962b3d1` | Who painted the Mona Lisa? | `worker-775569bccb-kntq6` (node `8mkq`) | `answer` | 17:12:13.3 | 13.3 | Yes |
| 2 | `worker-775569bccb-6cmq8` | 12 Dec 09:58:48 | `646e93f37050` | How does the internet work? | `worker-775569bccb-kntq6` (node `8mkq`) | `answer` | 09:59:03.1 | 15.1 | Yes |
| 3 | `worker-775569bccb-zvbtb` | 12 Dec 10:06:16 | `1223415fdfcf` | What is a black hole? | `worker-775569bccb-d9h2j` (node `lptx`) | `rewrite` | 10:06:31.3 | 15.3 | Yes |

Event sequence for each job (from the `events` stream):

1. `job_queued`
2. `job_claimed`, `"via": "new"`, 1 delivery, by the killed pod
3. the killed pod's step events stop
4. `job_claimed`, `"via": "reclaim"`, 2 deliveries, `previous_owner` is the killed pod, by the new pod
5. `job_resumed` by the new pod
6. the new pod's step events
7. `job_done`

## Findings

- **A different pod finished every job.** In all three kills the job was re-claimed by a worker other than the one that was killed, and each job reached `job_done`. No job was lost.
- **Recovery took 13 to 15 seconds.** The design waits until a dead worker's claim has been idle for more than 10 seconds before another worker takes the job. The measured time is that wait plus the polling delay.
- **Work was kept when there was work to keep.** In kills 1 and 2 the checkpoint already held the query, the passages, and the relevance check (`completed`: `attempts`, `passages`, `query`, `sufficient`), and the new worker went straight to the `answer` step. In kill 3 the checkpoint held only `attempts`, so the job restarted from `rewrite`. That matches the kill landing before the first step had finished. This reading of the `completed` list comes from the field names, not from the worker code.
- **Redeliveries stayed low.** Each job was delivered twice (the original claim and one reclaim). The design moves a job to a dead-letter list only after more than 3 deliveries.
- **Two pods did the recoveries.** `kntq6` took over twice and `d9h2j` once, so the kills involved two different recovering pods, not three.

## Limitations

- Only worker crashes were tested, three times, with the stub LLM. Qdrant pod failure, machine failure and gateway failure were not tested.
- Redis was not killed. It runs as a single replica with no persistence, so a Redis failure would lose the queue.
- The events are held in memory in Redis. They were read from the live stream and are not stored elsewhere.

## 2-minute demo script

On screen: the dashboard in Logical view with Traffic on and Kill mode on.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Questions flowing through the diagram. | "Questions keep flowing through the queue to the workers. Now I will break one while it is working." |
| 0:15 | Click a busy worker, read its popover, press Kill. | "This worker is in the middle of a question. I am killing it with a SIGKILL, so it gets no chance to clean up." |
| 0:25 | The Resilience card filling in. | "Kubernetes starts a replacement. The job's claim goes idle, and after about 10 seconds another worker re-claims it." |
| 0:50 | The resumed step on the card. | "It reads the checkpoint from Postgres and continues from the last completed step. In our test runs this took 13 to 15 seconds." |
| 1:15 | The job finishing on the dashboard. | "The answer still arrives. The job was claimed twice and answered once." |
| 1:35 | The results table. | "We did this three times: each time a different worker took over and the job finished. Two resumed at the answer step, one restarted from the first step because it was killed early." |
| 1:55 | Close. | "The limit is Redis: one replica, no persistence. If it dies, we lose the queue." |
