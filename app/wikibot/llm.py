"""The single place that talks to an LLM. Switch providers here, nowhere else."""
from __future__ import annotations

import logging
import time
from typing import Callable

from . import config
from .events import Ctx

log = logging.getLogger(__name__)

_client = None


def _openai():
    global _client
    if _client is None:
        from openai import OpenAI

        if not config.OPENROUTER_API_KEY:
            raise RuntimeError("LLM_MODE=openrouter but OPENROUTER_API_KEY is empty")
        _client = OpenAI(
            base_url=config.OPENROUTER_BASE_URL,
            api_key=config.OPENROUTER_API_KEY,
            timeout=config.LLM_TIMEOUT_SECONDS,
            max_retries=2,  # SDK retries 429/5xx with backoff
            default_headers={"X-Title": "wikibot-comp6231"},
        )
    return _client


def complete(prompt: str, *, ctx: Ctx, system: str | None = None, max_tokens: int = 600,
             temperature: float = 0.2, stub: Callable[[], str] | None = None) -> str:
    """Run one LLM call and emit llm_started / llm_call events around it.

    `stub` produces the canned response used when LLM_MODE=stub.
    """
    model = config.llm_model_name()
    ctx.emit("llm_started", model=model, prompt=prompt[:4000], prompt_chars=len(prompt),
             system=(system or "")[:500])
    t0 = time.perf_counter()
    tokens_in = tokens_out = None
    cost = None
    try:
        if config.LLM_MODE == "stub":
            time.sleep(config.STUB_DELAY_SECONDS)
            text = stub() if stub else "[stub] canned response"
            tokens_in, tokens_out = len(prompt) // 4, len(text) // 4
        else:
            messages = []
            if system:
                messages.append({"role": "system", "content": system})
            messages.append({"role": "user", "content": prompt})
            resp = _openai().chat.completions.create(
                model=model,
                messages=messages,
                max_tokens=max_tokens,
                temperature=temperature,
                extra_body={"usage": {"include": True}},  # OpenRouter returns cost
            )
            text = (resp.choices[0].message.content or "").strip()
            usage = resp.usage
            if usage is not None:
                tokens_in, tokens_out = usage.prompt_tokens, usage.completion_tokens
                cost = (getattr(usage, "model_extra", None) or {}).get("cost")
    except Exception as e:
        ctx.emit("llm_call", status="error", model=model, error=str(e)[:300],
                 latency_ms=round((time.perf_counter() - t0) * 1000))
        raise
    ctx.emit("llm_call", status="ok", model=model, tokens_in=tokens_in, tokens_out=tokens_out,
             cost=cost, latency_ms=round((time.perf_counter() - t0) * 1000),
             response=text[:1500])
    return text
