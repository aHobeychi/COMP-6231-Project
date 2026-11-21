"""The LangGraph agent: rewrite -> search -> check -> (rewrite again | answer).

Rule 1 from the brief: an interrupted node runs again from its start after a
crash, so every node is pure apart from emitting events. All durable effects
happen in the worker after the graph finishes, keyed by job_id.
"""
from __future__ import annotations

import time
from typing import TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph

from . import config, llm, slowmo
from .events import Ctx
from .search import search


class State(TypedDict, total=False):
    question: str
    query: str
    attempts: int
    passages: list[dict]
    sufficient: bool
    answer: str
    sources: list[dict]


SYSTEM = (
    "You answer questions using only the provided Simple English Wikipedia passages. "
    "Cite passages like [1], [2]. If the passages do not contain the answer, say so."
)


def _ctx(cfg: RunnableConfig, step: str, state: State) -> Ctx:
    return Ctx(job_id=cfg["configurable"]["thread_id"], step=step, attempt=state.get("attempts", 0))


def _node(name: str):
    """Wrap a node so it emits step_started / step_done."""

    def deco(fn):
        def wrapper(state: State, config: RunnableConfig):
            ctx = _ctx(config, name, state)
            ctx.emit("step_started")
            slowmo.pause()  # demo slow motion (0 s unless the dashboard turned it on)
            t0 = time.perf_counter()
            out = fn(state, ctx)
            ctx.emit("step_done", duration_ms=round((time.perf_counter() - t0) * 1000))
            return out

        wrapper.__name__ = name
        return wrapper

    return deco


@_node("rewrite")
def rewrite(state: State, ctx: Ctx) -> State:
    attempts = state.get("attempts", 0) + 1
    q = state["question"]
    if attempts == 1:
        prompt = (
            "Rewrite the user's question as a short search query for an encyclopedia. "
            "Return only the query, no quotes or explanation.\n\n"
            f"Question: {q}\nSearch query:"
        )
        stub = lambda: q  # noqa: E731
    else:
        seen = ", ".join(p["title"] for p in state.get("passages", [])[:5]) or "none"
        prompt = (
            "A search for the question below did not find good passages. Write a different, "
            "broader encyclopedia search query. Return only the query.\n\n"
            f"Question: {q}\nPrevious query: {state.get('query', '')}\n"
            f"Titles found (not good enough): {seen}\nNew search query:"
        )
        stub = lambda: q.split("?")[0]  # noqa: E731
    text = llm.complete(prompt, ctx=ctx.at("rewrite", attempts), max_tokens=60, stub=stub)
    query = (text.strip().splitlines() or [q])[0].strip().strip('"').strip()[:300] or q
    return {"query": query, "attempts": attempts}


@_node("search")
def search_node(state: State, ctx: Ctx) -> State:
    return {"passages": search(state["query"], ctx=ctx)}


@_node("check")
def check(state: State, ctx: Ctx) -> State:
    passages = state.get("passages", [])
    top = max((p["score"] for p in passages), default=0.0)
    sufficient = bool(passages) and top >= config.CHECK_MIN_SCORE
    ctx.emit("check_result", top_score=top, threshold=config.CHECK_MIN_SCORE, sufficient=sufficient,
             will_retry=not sufficient and state.get("attempts", 0) < config.MAX_ATTEMPTS)
    return {"sufficient": sufficient}


def route_after_check(state: State) -> str:
    if state.get("sufficient") or state.get("attempts", 0) >= config.MAX_ATTEMPTS:
        return "answer"
    return "rewrite"


@_node("answer")
def answer(state: State, ctx: Ctx) -> State:
    passages = state.get("passages", [])
    context = "\n\n".join(
        f"[{i}] {p['title']}\n{p['text'][:1500]}" for i, p in enumerate(passages, 1)
    )
    prompt = f"Passages:\n{context}\n\nQuestion: {state['question']}\nAnswer:"
    titles = ", ".join(p["title"] for p in passages) or "no passages"
    text = llm.complete(
        prompt, ctx=ctx, system=SYSTEM, max_tokens=500,
        stub=lambda: f"[stub answer] Based on: {titles}.",
    )
    sources = [{"n": i, "title": p["title"], "url": p["url"], "score": p["score"]}
               for i, p in enumerate(passages, 1)]
    return {"answer": text, "sources": sources}


def build(checkpointer):
    g = StateGraph(State)
    g.add_node("rewrite", rewrite)
    g.add_node("search", search_node)
    g.add_node("check", check)
    g.add_node("answer", answer)
    g.add_edge(START, "rewrite")
    g.add_edge("rewrite", "search")
    g.add_edge("search", "check")
    g.add_conditional_edges("check", route_after_check, {"rewrite": "rewrite", "answer": "answer"})
    g.add_edge("answer", END)
    return g.compile(checkpointer=checkpointer)
