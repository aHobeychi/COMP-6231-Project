"""Query embedding with the same model that produced the dataset vectors (gte-small)."""
from __future__ import annotations

import threading

from . import config

_model = None
_lock = threading.Lock()


def _get():
    global _model
    if _model is None:
        with _lock:
            if _model is None:
                import torch
                from sentence_transformers import SentenceTransformer  # heavy import, lazy

                # Force float32: newer sentence-transformers load gte-small in its saved
                # float16, which is very slow on CPU (worker startup hung for minutes)
                # and drifts from the float32 vectors in the dataset.
                _model = SentenceTransformer(config.EMBED_MODEL, device="cpu",
                                             model_kwargs={"dtype": torch.float32})
    return _model


def embed(text: str) -> list[float]:
    vec = _get().encode(text, normalize_embeddings=True, show_progress_bar=False)
    if len(vec) != config.VECTOR_DIM:
        raise RuntimeError(f"embedding dim {len(vec)} != VECTOR_DIM {config.VECTOR_DIM}")
    return vec.tolist()


def warmup() -> None:
    embed("warmup")
