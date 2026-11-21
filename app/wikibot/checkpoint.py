"""LangGraph Postgres checkpointer (Supabase in both local and cloud runs)."""
from __future__ import annotations

from langgraph.checkpoint.postgres import PostgresSaver
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from . import config

_SETUP_LOCK_ID = 6231_0001  # advisory lock so 3 workers don't run migrations at once


def make_saver() -> PostgresSaver:
    pool = ConnectionPool(
        conninfo=config.DATABASE_URL,
        min_size=1,
        max_size=4,
        open=True,
        # Settings LangGraph's PostgresSaver expects. prepare_threshold=0 needs a
        # session-mode connection (Supabase session pooler on port 5432 or direct).
        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},
    )
    saver = PostgresSaver(pool)
    with pool.connection() as conn:
        conn.execute("SELECT pg_advisory_lock(%s)", (_SETUP_LOCK_ID,))
        try:
            saver.setup()  # idempotent migrations
        finally:
            conn.execute("SELECT pg_advisory_unlock(%s)", (_SETUP_LOCK_ID,))
    return saver
