"""In-memory model of the whole running system, fed by the collectors.

Mutated from the Kubernetes watch thread and the asyncio loop, so every access
goes through one lock. `snapshot()` returns plain JSON-able data.
"""
from __future__ import annotations

import statistics
import threading
import time
from collections import OrderedDict, deque

GONE_LINGER_S = 6
MAX_JOBS = 300
MAX_JOB_EVENTS = 200


def _pct(values: list[float], p: float):
    if not values:
        return None
    v = sorted(values)
    return round(v[int(p * (len(v) - 1))])


class SystemModel:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        # Kubernetes
        self.k8s = {"ok": False, "error": "not connected yet"}
        self.nodes: list[dict] = []
        self.pods: dict[str, dict] = {}
        self.workloads: dict[str, dict] = {}
        # Redis
        self.queue: dict = {"ok": False}
        self.cache: dict = {"keys": None}
        self.heartbeats: dict[str, dict] = {}
        # Qdrant / Postgres
        self.qdrant: dict = {"pods": [], "shards": [], "collection": {}}
        self.postgres: dict = {"ok": False}
        # From events
        self.jobs: OrderedDict[str, dict] = OrderedDict()
        self.activity: dict[str, dict] = {}       # pod -> current job/step
        self.llm_inflight: dict[str, dict] = {}   # job_id:pod -> call
        self.llm = {"calls": 0, "errors": 0, "tokens_in": 0, "tokens_out": 0, "cost": 0.0,
                    "model": None}
        self.llm_lat: deque[float] = deque(maxlen=200)
        self.searches: dict[str, int] = {}        # coordinator pod -> count
        self.last_consistency: str | None = None
        self.loader: dict | None = None
        self.recent: deque[dict] = deque(maxlen=400)
        self.done_log: deque[tuple[float, float]] = deque(maxlen=2000)   # (ts, latency_ms)
        self.cache_log: deque[tuple[float, bool]] = deque(maxlen=4000)   # (ts, hit)
        self.failed = 0
        self.chaos: dict = {"enabled": False}
        self.slowmo = 0.0

    # ------------------------------------------------------------ kubernetes
    def set_pods(self, pods: list[dict]) -> None:
        with self.lock:
            now = time.time()
            names = {p["name"] for p in pods}
            for name, old in list(self.pods.items()):
                if name not in names and not old.get("gone_at"):
                    old.update(status="Gone", gone_at=now)
            for p in pods:
                self.pods[p["name"]] = p

    def upsert_pod(self, p: dict) -> None:
        with self.lock:
            self.pods[p["name"]] = p

    def remove_pod(self, name: str) -> None:
        with self.lock:
            if name in self.pods:
                self.pods[name].update(status="Gone", gone_at=time.time(), ready=False)
            self.activity.pop(name, None)

    # ---------------------------------------------------------------- events
    def _job(self, job_id: str, ts: float) -> dict:
        j = self.jobs.get(job_id)
        if j is None:
            j = {"id": job_id, "question": "", "status": "queued", "pod": None, "step": None,
                 "created": ts, "updated": ts, "resumed": False, "resumed_from": None,
                 "checkpoints": 0, "latency_ms": None, "events": deque(maxlen=MAX_JOB_EVENTS),
                 "owners": []}
            self.jobs[job_id] = j
            while len(self.jobs) > MAX_JOBS:
                self.jobs.popitem(last=False)
        return j

    def apply_event(self, ev: dict) -> None:
        with self.lock:
            self.recent.append(ev)
            t, ts, pod, d = ev["type"], ev["ts"], ev["pod"], ev["data"]
            jid = ev["job_id"]
            j = self._job(jid, ts) if jid and jid != "smoke-test" else None
            if j is not None:
                j["events"].append(ev)
                j["updated"] = ts
            if t == "job_queued" and j:
                j["question"] = d.get("question", "")
            elif t == "cache_hit":
                self.cache_log.append((ts, True))
                self.done_log.append((ts, d.get("latency_ms") or 0))
            elif t == "cache_miss":
                self.cache_log.append((ts, False))
            elif t == "job_claimed" and j:
                j.update(status="running", pod=pod)
                j["question"] = j["question"] or d.get("question", "")
                if not j["owners"] or j["owners"][-1] != pod:
                    j["owners"].append(pod)
                self.activity[pod] = {"job_id": jid, "step": None, "since": ts}
            elif t == "job_resumed" and j:
                j.update(resumed=True, resumed_from=d.get("from_step"))
            elif t == "step_started" and j:
                j["step"] = ev["step"]
                self.activity[pod] = {"job_id": jid, "step": ev["step"], "since": ts}
            elif t == "llm_started":
                self.llm_inflight[f"{jid}:{pod}"] = {
                    "job_id": jid, "pod": pod, "step": ev["step"], "model": d.get("model"),
                    "since": ts, "prompt": (d.get("prompt") or "")[:300]}
                self.llm["model"] = d.get("model")
            elif t == "llm_call":
                self.llm_inflight.pop(f"{jid}:{pod}", None)
                self.llm["calls"] += 1
                if d.get("status") != "ok":
                    self.llm["errors"] += 1
                self.llm["tokens_in"] += d.get("tokens_in") or 0
                self.llm["tokens_out"] += d.get("tokens_out") or 0
                self.llm["cost"] += d.get("cost") or 0.0
                if d.get("latency_ms") is not None:
                    self.llm_lat.append(d["latency_ms"])
            elif t == "qdrant_search":
                c = d.get("coordinator")
                if c:
                    self.searches[c] = self.searches.get(c, 0) + 1
                self.last_consistency = d.get("consistency", self.last_consistency)
            elif t == "checkpoint_saved" and j:
                j["checkpoints"] += 1
            elif t == "job_done" and j:
                j.update(status="done", latency_ms=d.get("latency_ms"), step=None)
                self.done_log.append((ts, d.get("latency_ms") or 0))
                self._clear_activity(pod, jid)
            elif t in ("job_failed", "job_error") and j:
                j["status"] = "failed" if t == "job_failed" else "error"
                if t == "job_failed":
                    self.failed += 1
                self._clear_activity(pod, jid)
            elif t == "worker_stopping":
                self.activity.pop(pod, None)
                for k in [k for k, v in self.llm_inflight.items() if v["pod"] == pod]:
                    self.llm_inflight.pop(k)
            elif t == "loader_progress":
                self.loader = {**d, "ts": ts, "pod": pod}

    def _clear_activity(self, pod: str, jid: str) -> None:
        a = self.activity.get(pod)
        if a and a["job_id"] == jid:
            self.activity.pop(pod, None)

    # -------------------------------------------------------------- snapshot
    def job_detail(self, job_id: str) -> dict | None:
        with self.lock:
            j = self.jobs.get(job_id)
            if not j:
                return None
            return {**j, "events": list(j["events"])}

    def snapshot(self) -> dict:
        with self.lock:
            now = time.time()
            for name in [n for n, p in self.pods.items()
                         if p.get("gone_at") and now - p["gone_at"] > GONE_LINGER_S]:
                self.pods.pop(name)
            # Activity of pods whose heartbeat vanished (killed) is stale.
            dead = [p for p in self.activity if p not in self.heartbeats]
            for p in dead:
                self.activity[p]["stale"] = True
            done_60 = [lat for ts, lat in self.done_log if now - ts <= 60]
            lat_5m = [lat for ts, lat in self.done_log if now - ts <= 300]
            cache_5m = [hit for ts, hit in self.cache_log if now - ts <= 300]
            jobs = [{k: v for k, v in j.items() if k != "events"} for j in reversed(self.jobs.values())]
            pods = list(self.pods.values())
            if not self.k8s.get("ok"):
                # Fallback outside Kubernetes: synthesize worker pods from heartbeats.
                known = {p["name"] for p in pods}
                for name, hb in self.heartbeats.items():
                    if name not in known:
                        pods.append({"name": name, "component": "worker", "node": hb.get("node"),
                                     "status": "Running", "ready": True, "created": 0, "restarts": 0})
            return {
                "ts": now,
                "k8s": dict(self.k8s),
                "nodes": list(self.nodes),
                "pods": pods,
                "workloads": dict(self.workloads),
                "queue": dict(self.queue),
                "cache": dict(self.cache),
                "heartbeats": dict(self.heartbeats),
                "activity": {k: dict(v) for k, v in self.activity.items()},
                "qdrant": {**self.qdrant, "searches": dict(self.searches),
                           "consistency": self.last_consistency},
                "postgres": dict(self.postgres),
                "llm": {**self.llm, "inflight": list(self.llm_inflight.values()),
                        "p50_ms": _pct(list(self.llm_lat), 0.5), "cost": round(self.llm["cost"], 5)},
                "loader": self.loader,
                "chaos": dict(self.chaos),
                "slowmo": self.slowmo,
                "jobs": jobs[:60],
                "counters": {
                    "qpm": len(done_60),
                    "p50_ms": _pct(lat_5m, 0.5),
                    "p95_ms": _pct(lat_5m, 0.95),
                    "cache_hit_rate": round(sum(cache_5m) / len(cache_5m), 3) if cache_5m else None,
                    "running": sum(1 for j in self.jobs.values() if j["status"] == "running"),
                    "failed": self.failed,
                    "avg_latency_ms": round(statistics.mean(lat_5m)) if lat_5m else None,
                },
            }

    def recent_events(self, n: int = 200) -> list[dict]:
        with self.lock:
            return list(self.recent)[-n:]
