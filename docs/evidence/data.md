# Dataset facts (B2 / milestone M1)

Measured 2026-12-07 on the **local kind cluster** (1 control plane + 3 worker nodes), Qdrant `v1.20.1`.

## Source

- Hugging Face dataset `Supabase/wikipedia-en-embeddings`, file `wiki_gte.ndjson.gz` (MIT licence)
- Content: **Simple English Wikipedia** passages (not full English Wikipedia)
- Embedding model: GTE-small (`thenlper/gte-small`)

## Schema and vectors

Measured with `python -m wikibot.loader --inspect` on the cached file, plus a 20,000-row norm check.

| Fact | Value |
|---|---|
| Columns | `id`, `body`, `embedding` (no `title` or `url` columns) |
| `body` format | `Title: <title> Content: <text>` |
| Vector column | `embedding` (float64 in the file, stored as float32 in Qdrant) |
| Dimension | **384** |
| Normalised? | **Yes (first 20,000 rows checked)**: L2 norm min 1.0, max 1.0 |
| Rows | **224,482** (`wc -l` of the decompressed file) |

Because the vectors are unit-length, cosine and dot-product rankings are identical. The collection uses cosine.

## Size (course requirement: at least 1 GB)

| Measure | Bytes | Size |
|---|---|---|
| Compressed file (`ls -l`) | 935,166,904 | 935 MB |
| **Decompressed** (`gunzip -c \| wc -c`) | **2,047,269,121** | **2.05 GB** |

**The decompressed dataset is 2.05 GB, so it meets the 1 GB requirement.**

The decompressed size was measured by streaming (`gunzip -c | wc -c`) instead of writing the file to disk, because the `dataset-cache` volume is 3 Gi. No unzipped copy was written, so there is no `du` figure; the number is the exact byte count of the decompressed stream.

## Qdrant storage per pod

Collection `wikipedia`: 6 shards × replication factor 2, `on_disk_payload=true`. Each pod holds 4 of the 12 shard replicas.

| Pod | Node | `du -sh /qdrant/storage` | Shards held | Points held |
|---|---|---|---|---|
| qdrant-0 | wikibot-worker | 532 MB | 0, 1, 3, 4 | 149,926 |
| qdrant-1 | wikibot-worker2 | 567 MB | 0, 2, 3, 5 | 150,667 |
| qdrant-2 | wikibot-worker3 | 555 MB | 1, 2, 4, 5 | 148,371 |
| **Total** | | **1.65 GB** | 12 replicas | 448,964 (= 2 × 224,482) |

Almost all of each pod's storage is the `wikipedia` collection (vectors, HNSW index, payload text and WAL).

## Shard layout (`make shards`)

```
shard  pod          state           points
------------------------------------------
    0  qdrant-0     Active           37157
    0  qdrant-1     Active           37157
    1  qdrant-0     Active           35132
    1  qdrant-2     Active           35132
    2  qdrant-1     Active           30724
    2  qdrant-2     Active           30724
    3  qdrant-0     Active           38954
    3  qdrant-1     Active           38954
    4  qdrant-0     Active           38683
    4  qdrant-2     Active           38683
    5  qdrant-1     Active           43832
    5  qdrant-2     Active           43832
------------------------------------------
distinct points (one replica per shard): 224482
```

The point count in Qdrant equals the number of rows in the file, so the load is complete.

## How to reproduce

```bash
# temporary pod that mounts the dataset cache volume (same image as the gateway)
IMG=$(kubectl -n wikibot get deploy gateway -o jsonpath='{.spec.template.spec.containers[0].image}')
# create pod b2-inspect with image $IMG, DATA_DIR=/data, volume dataset-cache mounted at /data, then:
kubectl -n wikibot exec b2-inspect -- python -m wikibot.loader --inspect
kubectl -n wikibot exec b2-inspect -- sh -c 'gunzip -c /data/wiki_gte.ndjson.gz | wc -c'
kubectl -n wikibot exec b2-inspect -- sh -c 'gunzip -c /data/wiki_gte.ndjson.gz | wc -l'
for i in 0 1 2; do kubectl -n wikibot exec qdrant-$i -- du -sh /qdrant/storage; done
make shards
kubectl -n wikibot delete pod b2-inspect
```
