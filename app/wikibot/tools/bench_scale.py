"""Feature 1: throughput benchmark through the real request path (gateway -> queue -> workers).

    python -m wikibot.tools.bench_scale --n 60 --concurrency 20 --label 3-workers
    python -m wikibot.tools.bench_scale --report      # table of all saved runs
"""
from __future__ import annotations

import argparse
import asyncio
import json
import statistics
import time

import httpx
import redis

from .. import config

TOPICS = [
    "the Eiffel Tower", "Ada Lovelace", "photosynthesis", "the Roman Empire", "black holes",
    "the Great Wall of China", "Marie Curie", "volcanoes", "the French Revolution", "DNA",
    "Albert Einstein", "the Amazon rainforest", "the Moon landing", "the printing press",
    "Mount Everest", "World War I", "the human heart", "the Nile", "Leonardo da Vinci",
    "electricity", "the Olympic Games", "dinosaurs", "Shakespeare", "the internet",
    "earthquakes", "the Pyramids of Giza", "Isaac Newton", "the Pacific Ocean", "vaccines",
    "the Renaissance", "Mars", "the Industrial Revolution", "penguins", "Beethoven",
    "the Cold War", "climate change", "Charles Darwin", "the Sahara", "computers",
    "Nelson Mandela", "the Titanic", "honey bees", "Antarctica", "the Silk Road", "jazz",
    "the Byzantine Empire", "tsunamis", "Galileo Galilei", "the Amazon River", "chess",
    "the solar system", "Montreal", "the Beatles", "the Moon", "Napoleon", "tea",
    "the Vikings", "rainbows", "Canada", "the Mona Lisa",
]
TEMPLATES = ["What is {}?", "Tell me about {}.", "Why is {} famous?", "Give a short history of {}."]
RESULTS_KEY = "bench:results"


def question(i: int) -> str:
    return TEMPLATES[(i // len(TOPICS)) % len(TEMPLATES)].format(TOPICS[i % len(TOPICS)])


async def one(client: httpx.AsyncClient, q: str, sem: asyncio.Semaphore) -> dict:
    async with sem:
        t0 = time.perf_counter()
        r = await client.post("/ask", json={"question": q, "no_cache": True})
        r.raise_for_status()
        job_id = r.json()["job_id"]
        res = (await client.get(f"/jobs/{job_id}/wait", params={"timeout": 300})).json()
        return {"ok": res.get("status") == "done", "latency": time.perf_counter() - t0,
                "worker": res.get("worker"), "resumed": res.get("resumed")}


async def run(n: int, concurrency: int) -> dict:
    sem = asyncio.Semaphore(concurrency)
    async with httpx.AsyncClient(base_url=config.GATEWAY_URL, timeout=330) as client:
        t0 = time.perf_counter()
        results = await asyncio.gather(*(one(client, question(i), sem) for i in range(n)))
        wall = time.perf_counter() - t0
    lat = sorted(r["latency"] for r in results if r["ok"])
    workers: dict[str, int] = {}
    for r in results:
        if r["worker"]:
            workers[r["worker"]] = workers.get(r["worker"], 0) + 1
    return {
        "n": n, "ok": len(lat), "wall_s": round(wall, 1),
        "q_per_min": round(len(lat) / wall * 60, 1),
        "p50_s": round(statistics.median(lat), 2) if lat else None,
        "p95_s": round(lat[int(0.95 * (len(lat) - 1))], 2) if lat else None,
        "per_worker": workers,
    }


def report(r: redis.Redis) -> None:
    runs = {k: json.loads(v) for k, v in r.hgetall(RESULTS_KEY).items()}
    print(f"{'label':<16}{'llm':<11}{'n':>4}{'ok':>5}{'q/min':>8}{'p50 s':>8}{'p95 s':>8}  workers used")
    for label, s in sorted(runs.items(), key=lambda kv: kv[1].get("ts", 0)):
        print(f"{label:<16}{s.get('llm', '?'):<11}{s['n']:>4}{s['ok']:>5}{s['q_per_min']:>8}"
              f"{s['p50_s'] or '-':>8}{s['p95_s'] or '-':>8}  {len(s['per_worker'])}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=60)
    ap.add_argument("--concurrency", type=int, default=20)
    ap.add_argument("--label", default="run")
    ap.add_argument("--llm", default="?", help="label only: which LLM mode the workers ran")
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--reset", action="store_true")
    args = ap.parse_args()
    r = redis.Redis.from_url(config.REDIS_URL, decode_responses=True)
    if args.reset:
        r.delete(RESULTS_KEY)
    if args.report:
        report(r)
        return
    summary = asyncio.run(run(args.n, args.concurrency))
    summary.update(label=args.label, llm=args.llm, ts=time.time())
    r.hset(RESULTS_KEY, args.label, json.dumps(summary))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
