"""Agent worker: consumes the `jobs` stream, runs the LangGraph agent, survives crashes.

Fault-tolerance protocol (PRD §5.2):
  * one consumer group, one consumer per pod; each job goes to exactly one worker
  * while a job runs, a heartbeat thread re-claims it every HEARTBEAT_SECONDS,
    which resets its idle time
  * any worker re-claims a job idle for more than RECLAIM_IDLE_MS (its owner died)
    and resumes it from the last LangGraph checkpoint in Postgres
  * results are written first, the stream entry is acked last
  * jobs delivered more than MAX_DELIVERIES times go to the dead-letter stream
"""
from __future__ import annotations

import json
import logging
import os
import signal
import threading
import time
from pathlib import Path

import redis

from . import config, embed, jobqueue as jq, slowmo
from .checkpoint import make_saver
from .events import Ctx, emit
from .graph import build

log = logging.getLogger("wikibot.worker")


class Worker:
    def __init__(self) -> None:
        self.me = config.POD_NAME
        self.r = redis.Redis.from_url(
            config.REDIS_URL, decode_responses=True, socket_timeout=15, health_check_interval=30
        )
        # RLock: the SIGTERM handler runs on the main thread and may interrupt it
        # while it already holds the lock.
        self.lock = threading.RLock()
        self.current: dict | None = None  # {"msg_id", "job_id", "since"}
        self.graph = None

    # ---------------------------------------------------------------- startup
    def start(self) -> None:
        jq.ensure_group(self.r)
        self.graph = build(make_saver())
        embed.warmup()
        Path("/tmp/ready").touch()
        signal.signal(signal.SIGTERM, self._on_sigterm)
        threading.Thread(target=self._heartbeat_loop, name="heartbeat", daemon=True).start()
        emit("worker_started", llm_mode=config.LLM_MODE, model=config.llm_model_name())
        log.info("worker %s ready on node %s (llm=%s)", self.me, config.NODE_NAME, config.LLM_MODE)
        self._loop()

    def _loop(self) -> None:
        last_cleanup = 0.0
        while True:
            if time.time() - last_cleanup > 30:
                self._cleanup_consumers()
                last_cleanup = time.time()
            try:
                got = self._reclaim() or self._read_new()
            except redis.RedisError as e:
                log.warning("redis error while polling: %s", e)
                time.sleep(1)
                continue
            if got:
                self._handle(*got)

    # --------------------------------------------------------------- polling
    def _read_new(self):
        res = self.r.xreadgroup(jq.GROUP, self.me, {jq.JOBS: ">"}, count=1, block=5000)
        if not res:
            return None
        _stream, entries = res[0]
        if not entries:
            return None
        msg_id, fields = entries[0]
        return msg_id, fields, "new", None

    def _reclaim(self):
        """Take over a job whose owner stopped heartbeating."""
        stale = self.r.xpending_range(jq.JOBS, jq.GROUP, min="-", max="+", count=5,
                                      idle=config.RECLAIM_IDLE_MS)
        for entry in stale:
            claimed = self.r.xclaim(jq.JOBS, jq.GROUP, self.me,
                                    min_idle_time=config.RECLAIM_IDLE_MS,
                                    message_ids=[entry["message_id"]])
            if not claimed:
                continue  # someone else got it first
            msg_id, fields = claimed[0]
            if not fields:  # entry was deleted; drop it from the PEL
                self.r.xack(jq.JOBS, jq.GROUP, msg_id)
                continue
            return msg_id, fields, "reclaim", entry["consumer"]
        return None

    def _deliveries(self, msg_id: str) -> int:
        p = self.r.xpending_range(jq.JOBS, jq.GROUP, min=msg_id, max=msg_id, count=1)
        return int(p[0]["times_delivered"]) if p else 1

    # -------------------------------------------------------------- handling
    def _handle(self, msg_id: str, fields: dict, via: str, prev_owner: str | None) -> None:
        job_id = fields.get("job_id") or msg_id
        ctx = Ctx(job_id)
        deliveries = self._deliveries(msg_id)
        if deliveries > config.MAX_DELIVERIES:
            self._dead_letter(msg_id, fields, deliveries, ctx)
            return
        with self.lock:
            self.current = {"msg_id": msg_id, "job_id": job_id, "since": time.time()}
        try:
            ctx.emit("job_claimed", via=via, previous_owner=prev_owner, deliveries=deliveries,
                     question=fields.get("question", "")[:300])
            slowmo.pause()  # demo slow motion: let the audience see the claim
            values, resumed = self._run_graph(job_id, fields, ctx)
            slowmo.pause(0.5)  # ...and the moment before the result is written + acked
            self._finish(msg_id, fields, values, resumed, ctx)
        except Exception as e:  # noqa: BLE001
            # Not acked: heartbeat stops, the job goes idle and is re-claimed later.
            log.exception("job %s failed on %s", job_id, self.me)
            ctx.emit("job_error", error=str(e)[:500], deliveries=deliveries)
        finally:
            with self.lock:
                self.current = None

    def _run_graph(self, job_id: str, fields: dict, ctx: Ctx) -> tuple[dict, bool]:
        cfg = {"configurable": {"thread_id": job_id}}
        snap = self.graph.get_state(cfg)
        resumed = False
        if snap.next:
            # Rule 2: unfinished work exists in the checkpoint -> continue it.
            resumed = True
            ctx.emit("job_resumed", from_step=snap.next[0],
                     checkpoint_id=snap.config["configurable"].get("checkpoint_id"),
                     completed=sorted(k for k in snap.values if k != "question"))
            inp = None
        elif snap.values.get("answer"):
            # Graph finished but the previous owner died before acking.
            ctx.emit("job_resumed", from_step="finish",
                     checkpoint_id=snap.config["configurable"].get("checkpoint_id"))
            return snap.values, True
        else:
            inp = {"question": fields["question"], "attempts": 0}

        for chunk in self.graph.stream(inp, cfg, stream_mode="updates", durability="sync"):
            for node in chunk:
                if node.startswith("__"):
                    continue
                s = self.graph.get_state(cfg)
                ctx.at(node).emit("checkpoint_saved",
                                  checkpoint_id=s.config["configurable"].get("checkpoint_id"),
                                  next=list(s.next))
        return self.graph.get_state(cfg).values, resumed

    def _finish(self, msg_id: str, fields: dict, values: dict, resumed: bool, ctx: Ctx) -> None:
        job_id = ctx.job_id
        enqueued = float(fields.get("enqueued_at") or time.time())
        latency_ms = round((time.time() - enqueued) * 1000)
        result = {
            "job_id": job_id,
            "status": "done",
            "question": fields.get("question", ""),
            "answer": values.get("answer", ""),
            "sources": values.get("sources", []),
            "worker": self.me,
            "node": config.NODE_NAME,
            "resumed": resumed,
            "attempts": values.get("attempts"),
            "latency_ms": latency_ms,
            "source": "worker",
        }
        cached = {k: result[k] for k in ("question", "answer", "sources", "job_id")}
        cached["cached_at"] = time.time()
        pipe = self.r.pipeline()
        pipe.set(jq.result_key(job_id), json.dumps(result), ex=config.RESULT_TTL_SECONDS)
        if fields.get("cache_key"):
            pipe.set(jq.cache_key(fields["cache_key"]), json.dumps(cached), ex=config.CACHE_TTL_SECONDS)
        pipe.execute()
        ctx.emit("job_done", latency_ms=latency_ms, resumed=resumed, attempts=values.get("attempts"),
                 n_sources=len(result["sources"]))
        # Ack last: a crash before this line leaves the job re-claimable.
        self.r.xack(jq.JOBS, jq.GROUP, msg_id)
        self.r.xdel(jq.JOBS, msg_id)

    def _dead_letter(self, msg_id: str, fields: dict, deliveries: int, ctx: Ctx) -> None:
        self.r.xadd(jq.DEAD, {**fields, "msg_id": msg_id, "deliveries": str(deliveries)})
        self.r.set(jq.result_key(ctx.job_id), json.dumps({
            "job_id": ctx.job_id, "status": "failed",
            "error": f"gave up after {deliveries - 1} deliveries"}), ex=config.RESULT_TTL_SECONDS)
        ctx.emit("job_failed", deliveries=deliveries, error="max deliveries exceeded")
        self.r.xack(jq.JOBS, jq.GROUP, msg_id)
        self.r.xdel(jq.JOBS, msg_id)

    # ------------------------------------------------------------- liveness
    def _heartbeat_loop(self) -> None:
        while True:
            with self.lock:
                cur = dict(self.current) if self.current else None
            try:
                self.r.set(jq.heartbeat_key(self.me), json.dumps({
                    "pod": self.me, "node": config.NODE_NAME, "ts": time.time(),
                    "job_id": cur["job_id"] if cur else None,
                    "since": cur["since"] if cur else None,
                }), ex=config.HEARTBEAT_TTL_SECONDS)
                if cur:
                    # Re-claiming our own entry resets its idle time (JUSTID: no
                    # delivery-count bump), so nobody steals a slow-but-alive job.
                    self.r.xclaim(jq.JOBS, jq.GROUP, self.me, min_idle_time=0,
                                  message_ids=[cur["msg_id"]], justid=True)
            except redis.RedisError as e:
                log.warning("heartbeat failed: %s", e)
            time.sleep(config.HEARTBEAT_SECONDS)

    def _cleanup_consumers(self) -> None:
        """Remove consumers of pods that are gone and own nothing (keeps the group tidy)."""
        try:
            for c in self.r.xinfo_consumers(jq.JOBS, jq.GROUP):
                name = c["name"]
                if (name != self.me and int(c.get("pending", 0)) == 0
                        and int(c.get("idle", 0)) > 60_000
                        and not self.r.exists(jq.heartbeat_key(name))):
                    self.r.xgroup_delconsumer(jq.JOBS, jq.GROUP, name)
        except redis.RedisError as e:
            log.debug("consumer cleanup skipped: %s", e)

    def _on_sigterm(self, *_):
        # Leave the in-flight job un-acked; another worker re-claims it.
        with self.lock:
            job = self.current["job_id"] if self.current else None
        emit("worker_stopping", job_id=job, reason="SIGTERM")
        try:
            self.r.delete(jq.heartbeat_key(self.me))
        finally:
            os._exit(0)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    Worker().start()


if __name__ == "__main__":
    main()
