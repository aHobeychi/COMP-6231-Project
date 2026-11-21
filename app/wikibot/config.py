"""All configuration comes from environment variables (ConfigMap + Secret in Kubernetes)."""
from __future__ import annotations

import os
import socket


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default)


def _int(name: str, default: int) -> int:
    return int(_env(name, str(default)))


def _float(name: str, default: float) -> float:
    return float(_env(name, str(default)))


def _list(name: str, default: str) -> list[str]:
    return [x.strip() for x in _env(name, default).split(",") if x.strip()]


# --- identity (Downward API in Kubernetes) ---
POD_NAME = _env("POD_NAME") or socket.gethostname()
NODE_NAME = _env("NODE_NAME", "local")
NAMESPACE = _env("NAMESPACE", "wikibot")

# --- services ---
REDIS_URL = _env("REDIS_URL", "redis://localhost:6379/0")
# One entry per Qdrant pod (headless-service DNS), so we can pick a coordinator
# explicitly and see/skip a dead node.
QDRANT_HOSTS = _list("QDRANT_HOSTS", "localhost:6333")
COLLECTION = _env("COLLECTION", "wikipedia")
DATABASE_URL = _env("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/postgres")
GATEWAY_URL = _env("GATEWAY_URL", "http://localhost:8000")

# --- LLM ---
LLM_MODE = _env("LLM_MODE", "stub")  # openrouter | stub
OPENROUTER_API_KEY = _env("OPENROUTER_API_KEY")
OPENROUTER_MODEL = _env("OPENROUTER_MODEL", "deepseek/deepseek-chat")
OPENROUTER_BASE_URL = _env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
LLM_TIMEOUT_SECONDS = _float("LLM_TIMEOUT_SECONDS", 30)
STUB_DELAY_SECONDS = _float("STUB_DELAY_SECONDS", 3)

# --- retrieval / agent ---
EMBED_MODEL = _env("EMBED_MODEL", "thenlper/gte-small")
VECTOR_DIM = _int("VECTOR_DIM", 384)
TOP_K = _int("TOP_K", 5)
CHECK_MIN_SCORE = _float("CHECK_MIN_SCORE", 0.80)
MAX_ATTEMPTS = _int("MAX_ATTEMPTS", 2)
READ_CONSISTENCY = _env("READ_CONSISTENCY", "1")  # 1 | 2 | majority | quorum | all
QDRANT_TIMEOUT_SECONDS = _int("QDRANT_TIMEOUT_SECONDS", 5)

# --- queue / cache / fault tolerance ---
CACHE_TTL_SECONDS = _int("CACHE_TTL_SECONDS", 24 * 3600)
RESULT_TTL_SECONDS = _int("RESULT_TTL_SECONDS", 3600)
HEARTBEAT_SECONDS = _float("HEARTBEAT_SECONDS", 2)
HEARTBEAT_TTL_SECONDS = _int("HEARTBEAT_TTL_SECONDS", 5)
RECLAIM_IDLE_MS = _int("RECLAIM_IDLE_MS", 10_000)
MAX_DELIVERIES = _int("MAX_DELIVERIES", 3)
EVENTS_MAXLEN = _int("EVENTS_MAXLEN", 50_000)

# --- dashboard kill mode (chaos) ---
# Off unless the deployment opts in (local overlay does, via the chaos component).
# CHAOS_TOKEN, if set, must be sent as X-Chaos-Token (use it on any shared cluster).
CHAOS_ENABLED = _env("CHAOS_ENABLED", "").lower() in ("1", "true", "yes")
CHAOS_TOKEN = _env("CHAOS_TOKEN")

# --- collection layout ---
SHARD_NUMBER = _int("SHARD_NUMBER", 6)
REPLICATION_FACTOR = _int("REPLICATION_FACTOR", 2)
WRITE_CONSISTENCY_FACTOR = _int("WRITE_CONSISTENCY_FACTOR", 1)

# --- dataset loader ---
DATASET_REPO = _env("DATASET_REPO", "Supabase/wikipedia-en-embeddings")
DATASET_FILE = _env("DATASET_FILE", "wiki_gte.ndjson.gz")
VECTOR_FIELD = _env("VECTOR_FIELD", "embedding")
EXPECTED_ROWS = _int("EXPECTED_ROWS", 224_482)
LOAD_LIMIT = _int("LOAD_LIMIT", 0)  # 0 = whole file
LOAD_BATCH = _int("LOAD_BATCH", 256)
LOAD_PARALLEL = _int("LOAD_PARALLEL", 4)
DATA_DIR = _env("DATA_DIR", "/data")
WIKI_BASE_URL = _env("WIKI_BASE_URL", "https://simple.wikipedia.org/wiki/")


def llm_model_name() -> str:
    return OPENROUTER_MODEL if LLM_MODE == "openrouter" else "stub"
