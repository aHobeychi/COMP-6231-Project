"""Live system dashboard backend (PRD §5.8.2).

Collectors build one in-memory model of the running system:
  * Kubernetes watch (pods) + polls (deployments, statefulsets, nodes)  [thread]
  * Redis: tail the `events` stream; poll queue / consumer group / heartbeats
  * Qdrant: poll every pod's cluster + collection endpoints via headless DNS
  * Postgres: read-only checkpoint stats
Browsers get a full snapshot on connect, then a fresh snapshot every 500 ms
plus every event as it happens, over one WebSocket.

It is off the request path: killing this pod never affects answers.
"""
from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import redis.asyncio as aioredis
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .. import config, jobqueue as jq, slowmo
from ..events import STREAM as EVENTS, decode, emit_async
from ..search import pod_of
from .model import SystemModel

log = logging.getLogger("wikibot.dashboard")
STATIC = Path(__file__).parent / "static"
MODEL = SystemModel()
MODEL.chaos = {"enabled": config.CHAOS_ENABLED, "token_required": bool(config.CHAOS_TOKEN)}
CLIENTS: set[WebSocket] = set()
K8S: dict = {}  # filled by k8s_thread: {"v1": CoreV1Api}

# Kill mode never touches these: the dashboard (you'd lose the view), the toolbox
# (benchmarks run there) and Redis (single replica, no persistence: killing it
# loses the queue and cache; a known single point of failure, see docs).
CHAOS_PROTECTED = {"dashboard", "toolbox", "redis"}


# ======================================================================= k8s
def _component(labels: dict, name: str) -> str:
    return (labels.get("app") or labels.get("app.kubernetes.io/name")
            or labels.get("job-name") and "loader" or name.rsplit("-", 2)[0])


def _pod_info(p) -> dict:
    st = p.status
    phase = st.phase or "Unknown"
    ready = any(c.type == "Ready" and c.status == "True" for c in (st.conditions or []))
    status = phase
    reason = None
    for cs in (st.container_statuses or []):
        if cs.state and cs.state.waiting:
            reason = cs.state.waiting.reason
    if p.metadata.deletion_timestamp:
        status = "Terminating"
    elif phase == "Pending":
        status = reason or ("Pending" if not p.spec.node_name else "ContainerCreating")
    elif phase == "Running":
        status = "Running" if ready else (reason or "Starting")
    labels = p.metadata.labels or {}
    return {
        "name": p.metadata.name,
        "component": _component(labels, p.metadata.name),
        "node": p.spec.node_name,
        "status": status,
        "ready": ready,
        "restarts": sum(cs.restart_count for cs in (st.container_statuses or [])),
        "created": p.metadata.creation_timestamp.timestamp() if p.metadata.creation_timestamp else 0,
        "ip": st.pod_ip,
    }


def k8s_thread() -> None:
    try:
        from kubernetes import client, config as kcfg, watch
    except ImportError:
        MODEL.k8s = {"ok": False, "error": "kubernetes client not installed"}
        return
    try:
        kcfg.load_incluster_config()
    except Exception:  # noqa: BLE001
        try:
            kcfg.load_kube_config()
        except Exception as e:  # noqa: BLE001
            MODEL.k8s = {"ok": False, "error": f"no kube config: {e}"}
            return
    v1, apps = client.CoreV1Api(), client.AppsV1Api()
    K8S["v1"] = v1
    ns = config.NAMESPACE

    def poll_workloads():
        while True:
            try:
                wl = {}
                for d in apps.list_namespaced_deployment(ns).items:
                    wl[d.metadata.name] = {"kind": "Deployment", "desired": d.spec.replicas or 0,
                                           "ready": d.status.ready_replicas or 0}
                for s in apps.list_namespaced_stateful_set(ns).items:
                    wl[s.metadata.name] = {"kind": "StatefulSet", "desired": s.spec.replicas or 0,
                                           "ready": s.status.ready_replicas or 0}
                MODEL.workloads = wl
            except Exception as e:  # noqa: BLE001
                log.debug("workload poll: %s", e)
            try:
                nodes = []
                for n in v1.list_node().items:
                    labels = n.metadata.labels or {}
                    nodes.append({
                        "name": n.metadata.name,
                        "ready": any(c.type == "Ready" and c.status == "True" for c in n.status.conditions or []),
                        "control_plane": "node-role.kubernetes.io/control-plane" in labels,
                        "unschedulable": bool(n.spec.unschedulable),
                    })
                MODEL.nodes = sorted(nodes, key=lambda n: (not n["control_plane"], n["name"]))
            except Exception as e:  # noqa: BLE001 - RBAC may forbid nodes; physical view degrades
                log.debug("node poll: %s", e)
            time.sleep(3)

    threading.Thread(target=poll_workloads, daemon=True).start()

    while True:
        try:
            listing = v1.list_namespaced_pod(ns)
            MODEL.set_pods([_pod_info(p) for p in listing.items])
            MODEL.k8s = {"ok": True, "error": None}
            w = watch.Watch()
            for ev in w.stream(v1.list_namespaced_pod, ns,
                               resource_version=listing.metadata.resource_version, timeout_seconds=300):
                obj = ev["object"]
                if ev["type"] == "DELETED":
                    MODEL.remove_pod(obj.metadata.name)
                else:
                    MODEL.upsert_pod(_pod_info(obj))
        except Exception as e:  # noqa: BLE001 - 410 Gone, API hiccups: relist
            MODEL.k8s = {"ok": False, "error": str(e)[:200]}
            log.warning("k8s watch restart: %s", e)
            time.sleep(2)


# ===================================================================== redis
async def events_loop(r) -> None:
    # Seed with recent history so a restarted dashboard rebuilds state quickly.
    try:
        for eid, f in reversed(await r.xrevrange(EVENTS, count=1000)):
            MODEL.apply_event(decode(eid, f))
    except Exception as e:  # noqa: BLE001
        log.warning("event backlog: %s", e)
    last = "$"
    while True:
        try:
            res = await r.xread({EVENTS: last}, block=5000, count=500)
        except Exception as e:  # noqa: BLE001
            log.warning("events xread: %s", e)
            await asyncio.sleep(1)
            continue
        for _stream, entries in res or []:
            for eid, f in entries:
                last = eid
                ev = decode(eid, f)
                MODEL.apply_event(ev)
                await broadcast({"type": "event", "event": ev})


async def queue_loop(r) -> None:
    last_cache_scan = 0.0
    while True:
        try:
            q: dict = {"ok": True}
            if await r.exists(jq.JOBS):
                q["length"] = await r.xlen(jq.JOBS)
                groups = await r.xinfo_groups(jq.JOBS)
                g = next((g for g in groups if g["name"] == jq.GROUP), None)
                q["lag"] = g.get("lag") if g else None
                q["pending_count"] = g.get("pending") if g else 0
                q["consumers"] = [{"name": c["name"], "pending": c["pending"], "idle_ms": c["idle"]}
                                  for c in (await r.xinfo_consumers(jq.JOBS, jq.GROUP) if g else [])]
                pend = await r.xpending_range(jq.JOBS, jq.GROUP, min="-", max="+", count=100) if g else []
                owner = {p["message_id"]: p for p in pend}
                entries = await r.xrange(jq.JOBS, "-", "+", count=200)
                q["waiting"], q["pending"] = [], []
                for mid, f in entries:
                    item = {"msg_id": mid, "job_id": f.get("job_id"), "question": (f.get("question") or "")[:120]}
                    if mid in owner:
                        item.update(consumer=owner[mid]["consumer"],
                                    idle_ms=owner[mid]["time_since_delivered"],
                                    deliveries=owner[mid]["times_delivered"])
                        q["pending"].append(item)
                    else:
                        q["waiting"].append(item)
            else:
                q.update(length=0, waiting=[], pending=[], consumers=[], lag=0, pending_count=0)
            q["dead"] = await r.xlen(jq.DEAD) if await r.exists(jq.DEAD) else 0
            MODEL.queue = q
            try:
                MODEL.slowmo = float(await r.get(jq.SLOWMO) or 0)
            except ValueError:
                MODEL.slowmo = 0.0

            hbs = {}
            keys = [k async for k in r.scan_iter("worker:*", count=200)]
            if keys:
                for k, v in zip(keys, await r.mget(keys)):
                    if v:
                        hb = json.loads(v)
                        hbs[hb["pod"]] = hb
            MODEL.heartbeats = hbs

            if time.time() - last_cache_scan > 5:
                n = 0
                async for _ in r.scan_iter("cache:*", count=1000):
                    n += 1
                    if n >= 20000:
                        break
                MODEL.cache = {"keys": n}
                last_cache_scan = time.time()
        except Exception as e:  # noqa: BLE001
            MODEL.queue = {"ok": False, "error": str(e)[:200]}
        await asyncio.sleep(1)


# ==================================================================== qdrant
async def qdrant_loop() -> None:
    async with httpx.AsyncClient(timeout=1.5) as http:
        while True:
            pods, replicas, peers, collection = [], {}, {}, {}
            leader = None
            for host in config.QDRANT_HOSTS:
                pod = {"name": pod_of(host), "host": host, "up": False}
                try:
                    cl = (await http.get(f"http://{host}/cluster")).json()["result"]
                    pod.update(up=True, peer_id=str(cl.get("peer_id")))
                    leader = str((cl.get("raft_info") or {}).get("leader") or leader)
                    for pid, p in (cl.get("peers") or {}).items():
                        peers[str(pid)] = pod_of(p["uri"].split("//", 1)[-1])
                    cc = await http.get(f"http://{host}/collections/{config.COLLECTION}/cluster")
                    if cc.status_code == 200:
                        res = cc.json()["result"]
                        for s in res.get("local_shards", []):
                            replicas.setdefault(s["shard_id"], {})[pod["name"]] = {
                                "state": s.get("state"), "points": s.get("points_count"), "local": True}
                        for s in res.get("remote_shards", []):
                            rp = peers.get(str(s["peer_id"]), str(s["peer_id"]))
                            replicas.setdefault(s["shard_id"], {}).setdefault(
                                rp, {"state": s.get("state"), "points": None, "local": False})
                    if not collection:
                        ci = await http.get(f"http://{host}/collections/{config.COLLECTION}")
                        if ci.status_code == 200:
                            res = ci.json()["result"]
                            collection = {"exists": True, "status": res.get("status"),
                                          "points": res.get("points_count"),
                                          "shards": (res.get("config") or {}).get("params", {}).get("shard_number"),
                                          "rf": (res.get("config") or {}).get("params", {}).get("replication_factor")}
                        elif ci.status_code == 404:
                            collection = {"exists": False}
                except Exception as e:  # noqa: BLE001
                    pod["error"] = type(e).__name__
                pods.append(pod)
            for p in pods:
                p["leader"] = bool(p.get("peer_id")) and p.get("peer_id") == leader
            MODEL.qdrant = {
                "pods": pods,
                "shards": [{"shard_id": sid, "replicas": [{"pod": k, **v} for k, v in sorted(reps.items())]}
                           for sid, reps in sorted(replicas.items())],
                "collection": collection,
            }
            await asyncio.sleep(2)


# ================================================================== postgres
def postgres_thread() -> None:
    import psycopg

    conn = None
    while True:
        try:
            if conn is None or conn.closed:
                conn = psycopg.connect(config.DATABASE_URL, connect_timeout=5, autocommit=True)
            t0 = time.perf_counter()
            conn.execute("SELECT 1")
            latency = round((time.perf_counter() - t0) * 1000, 1)
            exists = conn.execute("SELECT to_regclass('public.checkpoints') IS NOT NULL").fetchone()[0]
            total, per_job = 0, {}
            if exists:
                total = conn.execute("SELECT count(*) FROM checkpoints").fetchone()[0]
                with MODEL.lock:
                    active = [j["id"] for j in MODEL.jobs.values() if j["status"] in ("running", "queued")]
                if active:
                    for tid, n in conn.execute(
                            "SELECT thread_id, count(*) FROM checkpoints WHERE thread_id = ANY(%s) "
                            "GROUP BY thread_id", (active,)).fetchall():
                        per_job[tid] = n
            MODEL.postgres = {"ok": True, "latency_ms": latency, "checkpoints": total,
                              "per_job": per_job, "tables": exists}
        except Exception as e:  # noqa: BLE001
            MODEL.postgres = {"ok": False, "error": str(e)[:200]}
            try:
                if conn is not None:
                    conn.close()
            except Exception:  # noqa: BLE001
                pass
            conn = None
        time.sleep(2)


# ================================================================ websocket
async def broadcast(msg: dict) -> None:
    if not CLIENTS:
        return
    data = json.dumps(msg, default=str)
    for ws in list(CLIENTS):
        try:
            await ws.send_text(data)
        except Exception:  # noqa: BLE001
            CLIENTS.discard(ws)


async def snapshot_loop() -> None:
    while True:
        await asyncio.sleep(0.5)
        if CLIENTS:
            await broadcast({"type": "state", "state": MODEL.snapshot()})


@asynccontextmanager
async def lifespan(_app: FastAPI):
    r = aioredis.from_url(config.REDIS_URL, decode_responses=True, socket_timeout=10)
    threading.Thread(target=k8s_thread, name="k8s", daemon=True).start()
    threading.Thread(target=postgres_thread, name="postgres", daemon=True).start()
    tasks = [asyncio.create_task(c) for c in
             (events_loop(r), queue_loop(r), qdrant_loop(), snapshot_loop())]
    app.state.http = httpx.AsyncClient(base_url=config.GATEWAY_URL, timeout=130)
    app.state.r = r
    yield
    for t in tasks:
        t.cancel()
    await app.state.http.aclose()
    await r.aclose()


app = FastAPI(title="wikibot dashboard", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.middleware("http")
async def no_cache_ui(request: Request, call_next):
    # After `make dev` the browser must pick up the new UI without a hard reload.
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html")


@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.get("/api/state")
async def state():
    return MODEL.snapshot()


@app.get("/api/jobs/{job_id}")
async def job_detail(job_id: str):
    j = MODEL.job_detail(job_id)
    if not j:
        raise HTTPException(404, "unknown job")
    return j


# The chat panel goes through the gateway, the same path as every other client.
@app.post("/api/ask")
async def ask(body: dict):
    resp = await app.state.http.post("/ask", json=body)
    return resp.json()


@app.get("/api/result/{job_id}")
async def result(job_id: str, timeout: float = 60):
    resp = await app.state.http.get(f"/jobs/{job_id}/wait", params={"timeout": timeout})
    return resp.json()


# ================================================================ kill mode
# Fault injection for the demo. Each action goes through the Kubernetes API with
# the dashboard's ServiceAccount, which only has these rights when the chaos
# component is deployed (infra/k8s/components/chaos). Every action is also
# written to the events stream, so it shows up in the log and the job timelines.
def _chaos_guard(request: Request) -> None:
    if not config.CHAOS_ENABLED:
        raise HTTPException(403, "kill mode is disabled (CHAOS_ENABLED is not set)")
    if config.CHAOS_TOKEN and request.headers.get("x-chaos-token") != config.CHAOS_TOKEN:
        raise HTTPException(401, "bad or missing X-Chaos-Token")
    if "v1" not in K8S:
        raise HTTPException(503, "no Kubernetes API connection")


def _kill_pod_sync(name: str) -> None:
    # Grace period 0 = no clean shutdown, as close to a crash as the API allows.
    K8S["v1"].delete_namespaced_pod(name, config.NAMESPACE, grace_period_seconds=0)


@app.post("/api/chaos/pod")
async def chaos_pod(body: dict, request: Request):
    _chaos_guard(request)
    name = str(body.get("name", ""))
    with MODEL.lock:
        pod = dict(MODEL.pods.get(name) or {})
        act = dict(MODEL.activity.get(name) or {})
    if not pod or pod.get("status") == "Gone":
        raise HTTPException(404, f"no such pod: {name}")
    if pod["component"] in CHAOS_PROTECTED:
        raise HTTPException(409, f"{pod['component']} is protected in kill mode")
    try:
        await asyncio.to_thread(_kill_pod_sync, name)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"kill failed: {e}") from e
    await emit_async(app.state.r, "chaos", job_id=act.get("job_id"), action="kill_pod", target=name,
                     component=pod["component"], target_node=pod.get("node"),
                     in_flight_step=act.get("step"))
    return {"ok": True, "killed": [name], "job_id": act.get("job_id"), "step": act.get("step")}


def _node_sync(name: str, action: str) -> dict:
    v1 = K8S["v1"]
    nodes = [n.metadata.name for n in v1.list_node().items] if name == "*" else [name]
    if action == "restore":
        for n in nodes:
            v1.patch_node(n, {"spec": {"unschedulable": False}})
        return {"restored": nodes}
    node = nodes[0]
    if any(n["name"] == node and n.get("control_plane") for n in MODEL.nodes):
        raise HTTPException(409, "the control plane is not a target")
    # 1. Cordon: nothing new may be scheduled here (the machine is "gone").
    v1.patch_node(node, {"spec": {"unschedulable": True}})
    # 2. Kill every app pod on it at once, like a power cut.
    killed, spared = [], []
    pods = v1.list_namespaced_pod(config.NAMESPACE, field_selector=f"spec.nodeName={node}").items
    for p in pods:
        comp = _component(p.metadata.labels or {}, p.metadata.name)
        if p.status.phase in ("Succeeded", "Failed"):
            continue
        if comp in CHAOS_PROTECTED:
            spared.append(p.metadata.name)
            continue
        v1.delete_namespaced_pod(p.metadata.name, config.NAMESPACE, grace_period_seconds=0)
        killed.append(p.metadata.name)
    return {"killed": killed, "spared": spared}


@app.post("/api/chaos/node")
async def chaos_node(body: dict, request: Request):
    _chaos_guard(request)
    name, action = str(body.get("name", "")), str(body.get("action", ""))
    if action not in ("fail", "restore") or not name or (name == "*" and action != "restore"):
        raise HTTPException(400, "body: {name, action: fail|restore} (name '*' only for restore)")
    # Snapshot in-flight jobs first: the pod watch clears activity as pods die.
    with MODEL.lock:
        busy = {p: a.get("job_id") for p, a in MODEL.activity.items()}
    try:
        res = await asyncio.to_thread(_node_sync, name, action)
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"node {action} failed: {e}") from e
    jobs = {p: j for p, j in busy.items() if p in res.get("killed", [])}
    await emit_async(app.state.r, "chaos", action=f"{action}_node", target=name, **res, jobs=jobs)
    # Reflect the cordon immediately instead of waiting for the next node poll.
    with MODEL.lock:
        for n in MODEL.nodes:
            if name in ("*", n["name"]):
                n["unschedulable"] = action == "fail"
    return {"ok": True, **res}


# ============================================================ slow motion
@app.post("/api/slowmo")
async def set_slowmo(body: dict, request: Request):
    """Pause N seconds at each visible step (workers + gateway read demo:slowmo)."""
    _chaos_guard(request)
    try:
        secs = min(max(float(body.get("seconds", 0)), 0.0), slowmo.MAX_SECONDS)
    except (TypeError, ValueError) as e:
        raise HTTPException(400, "body: {seconds: 0-10}") from e
    if secs > 0:
        await app.state.r.set(jq.SLOWMO, f"{secs:g}")
    else:
        await app.state.r.delete(jq.SLOWMO)
    MODEL.slowmo = secs
    await emit_async(app.state.r, "demo", action="slowmo", seconds=secs)
    return {"ok": True, "seconds": secs}


# ========================================================== cache viewer
@app.get("/api/cache")
async def cache_view(limit: int = 100):
    """What Redis holds: the answer cache entries, plus a summary of the keyspace."""
    r = app.state.r
    keys = []
    async for k in r.scan_iter("cache:*", count=500):
        keys.append(k)
        if len(keys) >= 2000:
            break
    entries = []
    if keys:
        pipe = r.pipeline()
        for k in keys:
            pipe.get(k)
            pipe.ttl(k)
        vals = await pipe.execute()
        for k, raw, ttl in zip(keys, vals[0::2], vals[1::2]):
            try:
                d = json.loads(raw) if raw else {}
            except ValueError:
                d = {}
            entries.append({
                "key": k, "question": d.get("question", ""), "answer": d.get("answer", ""),
                "sources": d.get("sources", []), "job_id": d.get("job_id"),
                "cached_at": d.get("cached_at"), "ttl_s": ttl, "bytes": len(raw or ""),
            })
    entries.sort(key=lambda e: e["cached_at"] or 0, reverse=True)

    async def count(pattern: str) -> int:
        n = 0
        async for _ in r.scan_iter(pattern, count=1000):
            n += 1
        return n

    async def xlen(name: str) -> int:
        return await r.xlen(name) if await r.exists(name) else 0

    info = await r.info("memory")
    keyspace = [
        {"name": "cache:*", "kind": "string (JSON)", "count": len(keys), "what": "answer cache, keyed by a hash of the normalised question, TTL 24 h"},
        {"name": "result:*", "kind": "string (JSON)", "count": await count("result:*"), "what": "each job's result, read by the gateway's long-poll, TTL 1 h"},
        {"name": jq.JOBS, "kind": "stream", "count": await xlen(jq.JOBS), "what": "the job queue (consumer group 'workers'); acked entries are deleted"},
        {"name": jq.DEAD, "kind": "stream", "count": await xlen(jq.DEAD), "what": "dead-letter: jobs that crashed too many workers"},
        {"name": EVENTS, "kind": "stream", "count": await xlen(EVENTS), "what": "telemetry events this dashboard draws from (capped)"},
        {"name": "worker:*", "kind": "string", "count": await count("worker:*"), "what": "heartbeats, 5 s TTL: a missing key = dead or stopped worker"},
    ]
    return {"entries": entries[:max(1, min(limit, 500))], "total": len(keys), "keyspace": keyspace,
            "memory": info.get("used_memory_human"), "dbsize": await r.dbsize()}


@app.delete("/api/cache/{key_hash}")
async def cache_evict(key_hash: str, request: Request):
    _chaos_guard(request)
    if not key_hash.isalnum():
        raise HTTPException(400, "bad key")
    n = await app.state.r.delete(jq.cache_key(key_hash))
    await emit_async(app.state.r, "demo", action="cache_evict", key=key_hash)
    return {"ok": True, "deleted": n}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    await ws.send_text(json.dumps({"type": "hello", "state": MODEL.snapshot(),
                                   "events": MODEL.recent_events(200)}, default=str))
    CLIENTS.add(ws)
    try:
        while True:
            await ws.receive_text()  # keepalive / ignored
    except WebSocketDisconnect:
        pass
    finally:
        CLIENTS.discard(ws)


def main() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    uvicorn.run("wikibot.dashboard.server:app", host="0.0.0.0", port=8080, log_level="info")


if __name__ == "__main__":
    main()
