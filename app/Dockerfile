# One image for every role: worker, gateway, dashboard, loader, toolbox.
# Build context: app/
# Pinned to the Python patch release the requirements were frozen against.
FROM python:3.11.18-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/opt/hf

WORKDIR /app

# CPU-only torch keeps the image small; wheels exist for amd64 and arm64.
# Pinned here (not in requirements.txt) because it comes from a separate index.
RUN pip install torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu

COPY requirements.txt .
RUN pip install -r requirements.txt

# Bake the query-embedding model into the image so pods start offline.
# Must be the same model that produced the dataset's wiki_gte vectors.
ARG EMBED_MODEL=thenlper/gte-small
ENV EMBED_MODEL=${EMBED_MODEL}
RUN python -c "import os; from sentence_transformers import SentenceTransformer; SentenceTransformer(os.environ['EMBED_MODEL'])" \
    && chmod -R a+rwX /opt/hf   # HF may write lock files even when reading the cache

COPY wikibot ./wikibot

RUN useradd --uid 1000 --create-home app && mkdir -p /data && chown app /data
USER 1000

CMD ["python", "-m", "wikibot.worker"]
