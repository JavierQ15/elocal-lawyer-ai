"""
RAG search utilities for BOE legislation.

This module implements an end-to-end retrieval pipeline:
embedding -> vector search -> text hydration -> deduplication ->
context expansion -> reranking -> LLM context formatting.
"""
from __future__ import annotations

import logging
import os
import time
from collections import defaultdict
from datetime import date
from typing import Dict, List, Optional

import numpy as np
from qdrant_client.models import FieldCondition, Filter, MatchValue, Range

from .embeddings import (
    QDRANT_COLLECTION_HIST,
    QDRANT_COLLECTION_VIG,
    generate_embedding,
    get_qdrant_client,
)

logger = logging.getLogger(__name__)


def _get_postgres_hook(pg_hook=None):
    """Return a PostgresHook instance, creating one if needed."""
    if pg_hook is not None:
        return pg_hook

    try:
        from airflow.providers.postgres.hooks.postgres import PostgresHook
    except Exception as exc:
        raise RuntimeError(
            "PostgresHook is required but could not be imported. "
            "Pass pg_hook explicitly or run inside Airflow."
        ) from exc

    postgres_conn_id = os.getenv("POSTGRES_CONN_ID", "postgres_default")
    return PostgresHook(postgres_conn_id=postgres_conn_id)


def _safe_int(value, default: int = 0) -> int:
    """Best-effort int conversion."""
    try:
        return int(value)
    except Exception:
        return default


def _safe_float(value, default: float = 0.0) -> float:
    """Best-effort float conversion."""
    try:
        return float(value)
    except Exception:
        return default


def _extract_result_payload(result) -> Dict:
    """Extract payload dict from a Qdrant result object."""
    payload = getattr(result, "payload", {}) or {}
    if not isinstance(payload, dict):
        return {}
    return payload


def _extract_fragment_id(result, payload: Dict) -> str:
    """Extract id_fragmento from Qdrant payload/result."""
    id_fragmento = payload.get("id_fragmento") or payload.get("_original_id")
    if id_fragmento:
        return str(id_fragmento)
    result_id = getattr(result, "id", None)
    return str(result_id) if result_id is not None else ""


def _build_base_results(search_result: List) -> List[Dict]:
    """Build normalized result dictionaries from Qdrant results."""
    results: List[Dict] = []

    for point in search_result:
        payload = _extract_result_payload(point)
        id_fragmento = _extract_fragment_id(point, payload)
        ordinal = _safe_int(payload.get("ordinal"), default=0)

        results.append(
            {
                "score": _safe_float(getattr(point, "score", 0.0), default=0.0),
                "texto": payload.get("texto", ""),
                "id_fragmento": id_fragmento,
                "articulo_ref": payload.get("articulo_ref"),
                "ordinal": ordinal,
                "metadata": payload,
            }
        )

    return results


def _fetch_text_by_fragment_ids(fragment_ids: List[str], pg_hook=None) -> Dict[str, str]:
    """
    Fetch texto_normalizado by fragment IDs from PostgreSQL.

    Returns:
        Map of id_fragmento -> texto_normalizado
    """
    if not fragment_ids:
        return {}

    hook = _get_postgres_hook(pg_hook=pg_hook)
    conn = hook.get_conn()
    cursor = conn.cursor()

    try:
        placeholders = ",".join(["%s"] * len(fragment_ids))
        sql = f"""
            SELECT id_fragmento, texto_normalizado
            FROM boe_fragmento
            WHERE id_fragmento IN ({placeholders})
        """
        cursor.execute(sql, tuple(fragment_ids))
        rows = cursor.fetchall()
        return {str(row[0]): row[1] for row in rows}
    finally:
        cursor.close()
        conn.close()


def _hydrate_results_with_text(results: List[Dict], pg_hook=None) -> List[Dict]:
    """Attach PostgreSQL text to results. Falls back to payload text where available."""
    fragment_ids = [r.get("id_fragmento") for r in results if r.get("id_fragmento")]

    if not fragment_ids:
        return results

    # Preserve order while deduplicating IDs.
    unique_fragment_ids = list(dict.fromkeys(fragment_ids))

    try:
        text_map = _fetch_text_by_fragment_ids(unique_fragment_ids, pg_hook=pg_hook)
    except Exception as exc:
        logger.error("PostgreSQL text hydration failed: %s", exc, exc_info=True)
        hydrated = []
        for item in results:
            updated = dict(item)
            updated["texto"] = "[ERROR]"
            hydrated.append(updated)
        return hydrated

    hydrated_results: List[Dict] = []
    for item in results:
        updated = dict(item)
        id_fragmento = updated.get("id_fragmento")
        db_text = text_map.get(id_fragmento, None)
        if db_text is not None:
            updated["texto"] = db_text
        else:
            updated["texto"] = updated.get("texto", "") or ""
        hydrated_results.append(updated)

    return hydrated_results


def search_vigente_with_text(
    query_embedding: List[float], limit: int = 5, pg_hook=None
) -> List[Dict]:
    """
    Search vigente collection and recover text from PostgreSQL.

    Args:
        query_embedding: Query embedding vector.
        limit: Max number of results.
        pg_hook: Optional Airflow PostgresHook.

    Returns:
        List of normalized result dictionaries.

    Raises:
        RuntimeError: If Qdrant search fails.
    """
    client = get_qdrant_client()
    logger.info("Searching vigente collection in Qdrant with limit=%s", limit)

    try:
        search_result = client.search(
            collection_name=QDRANT_COLLECTION_VIG,
            query_vector=query_embedding,
            limit=limit,
        )
    except Exception as exc:
        logger.error("Qdrant search failed for vigente collection: %s", exc, exc_info=True)
        raise RuntimeError(f"Failed searching vigente collection: {exc}") from exc

    base_results = _build_base_results(search_result)
    logger.info("Qdrant vigente results: %s", len(base_results))

    hydrated = _hydrate_results_with_text(base_results, pg_hook=pg_hook)
    logger.info("Hydrated vigente results with PostgreSQL text: %s", len(hydrated))
    return hydrated


def search_historico_with_text(
    query_embedding: List[float], as_of_date: date, limit: int = 5, pg_hook=None
) -> List[Dict]:
    """
    Search historical collection filtered by validity date and hydrate text.

    Args:
        query_embedding: Query embedding vector.
        as_of_date: Date used to filter valid historical versions.
        limit: Max number of results.
        pg_hook: Optional Airflow PostgresHook.

    Returns:
        List of normalized result dictionaries.

    Raises:
        RuntimeError: If Qdrant search fails.
    """
    client = get_qdrant_client()
    as_of_iso = as_of_date.isoformat()
    logger.info(
        "Searching historico collection in Qdrant as_of_date=%s limit=%s",
        as_of_iso,
        limit,
    )

    query_filter = Filter(
        must=[
            FieldCondition(
                key="vigencia_desde",
                range=Range(lte=as_of_iso),
            )
        ],
        should=[
            FieldCondition(
                key="vigencia_hasta",
                match=MatchValue(value=None),
            ),
            FieldCondition(
                key="vigencia_hasta",
                range=Range(gte=as_of_iso),
            ),
        ],
        min_should_match=1,
    )

    try:
        search_result = client.search(
            collection_name=QDRANT_COLLECTION_HIST,
            query_vector=query_embedding,
            query_filter=query_filter,
            limit=limit,
        )
    except Exception as exc:
        logger.error("Qdrant search failed for historico collection: %s", exc, exc_info=True)
        raise RuntimeError(f"Failed searching historico collection: {exc}") from exc

    base_results = _build_base_results(search_result)
    logger.info("Qdrant historico results: %s", len(base_results))

    hydrated = _hydrate_results_with_text(base_results, pg_hook=pg_hook)
    logger.info("Hydrated historico results with PostgreSQL text: %s", len(hydrated))
    return hydrated


def deduplicate_results(results: List[Dict], max_per_norma: int = 3) -> List[Dict]:
    """
    Limit repeated fragments from the same norma while preserving original order.

    Args:
        results: Sorted search results.
        max_per_norma: Maximum fragments per norma.

    Returns:
        Filtered results preserving score order.
    """
    if max_per_norma <= 0:
        return []

    deduplicated: List[Dict] = []
    counts: Dict[str, int] = defaultdict(int)

    for item in results:
        metadata = item.get("metadata", {}) or {}
        id_norma = metadata.get("id_norma")
        if not id_norma:
            id_norma = f"__no_norma__:{item.get('id_fragmento', '')}"

        if counts[id_norma] < max_per_norma:
            deduplicated.append(item)
            counts[id_norma] += 1

    return deduplicated


def _empty_context_result(result: Dict) -> Dict:
    """Return a shallow copy with empty before/after context lists."""
    updated = dict(result)
    updated["context_before"] = []
    updated["context_after"] = []
    return updated


def expand_context(results: List[Dict], window_size: int = 1, pg_hook=None) -> List[Dict]:
    """
    Enrich each result with adjacent fragments from the same version.

    Args:
        results: Search results.
        window_size: Number of fragments before/after.
        pg_hook: Optional Airflow PostgresHook.

    Returns:
        Results enriched with `context_before` and `context_after`.
    """
    if not results:
        return []

    if window_size <= 0:
        return [_empty_context_result(result) for result in results]

    try:
        hook = _get_postgres_hook(pg_hook=pg_hook)
    except Exception as exc:
        logger.error("Cannot expand context without PostgresHook: %s", exc, exc_info=True)
        return [_empty_context_result(result) for result in results]

    conn = hook.get_conn()
    cursor = conn.cursor()

    sql = """
        SELECT ordinal, texto_normalizado, articulo_ref
        FROM boe_fragmento
        WHERE id_version = %s
          AND ordinal BETWEEN %s AND %s
          AND ordinal != %s
        ORDER BY ordinal
    """

    enriched_results: List[Dict] = []

    try:
        for result in results:
            updated = _empty_context_result(result)
            metadata = updated.get("metadata", {}) or {}
            id_version = metadata.get("id_version")
            ordinal = _safe_int(updated.get("ordinal"), default=0)

            if not id_version:
                enriched_results.append(updated)
                continue

            min_ordinal = max(0, ordinal - window_size)
            max_ordinal = ordinal + window_size

            try:
                cursor.execute(sql, (id_version, min_ordinal, max_ordinal, ordinal))
                rows = cursor.fetchall()
            except Exception as exc:
                logger.error(
                    "Context expansion query failed for fragment %s: %s",
                    updated.get("id_fragmento"),
                    exc,
                    exc_info=True,
                )
                enriched_results.append(updated)
                continue

            context_before: List[Dict] = []
            context_after: List[Dict] = []

            for row in rows:
                row_ordinal = _safe_int(row[0], default=0)
                context_item = {
                    "ordinal": row_ordinal,
                    "texto": row[1] or "",
                    "articulo_ref": row[2],
                }
                if row_ordinal < ordinal:
                    context_before.append(context_item)
                elif row_ordinal > ordinal:
                    context_after.append(context_item)

            updated["context_before"] = context_before
            updated["context_after"] = context_after
            enriched_results.append(updated)
    finally:
        cursor.close()
        conn.close()

    return enriched_results


def _cosine_similarity(vec_a: List[float], vec_b: List[float]) -> float:
    """Compute cosine similarity between two vectors."""
    arr_a = np.asarray(vec_a, dtype=np.float32)
    arr_b = np.asarray(vec_b, dtype=np.float32)

    if arr_a.shape != arr_b.shape:
        min_size = min(arr_a.size, arr_b.size)
        if min_size == 0:
            return 0.0
        arr_a = arr_a[:min_size]
        arr_b = arr_b[:min_size]

    norm_a = np.linalg.norm(arr_a)
    norm_b = np.linalg.norm(arr_b)
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0

    return float(np.dot(arr_a, arr_b) / (norm_a * norm_b))


def rerank_results(query: str, results: List[Dict], top_k: int = 5) -> List[Dict]:
    """
    Rerank results with a second embedding similarity pass.

    Args:
        query: User query.
        results: Search results.
        top_k: Number of reranked results to return.

    Returns:
        Reranked list truncated to top_k.
    """
    if not results or top_k <= 0:
        return []

    try:
        query_embedding = generate_embedding(query)
    except Exception as exc:
        logger.error("Failed to generate query embedding for reranking: %s", exc, exc_info=True)
        return results[:top_k]

    reranked: List[Dict] = []
    for item in results:
        text = item.get("texto") or (item.get("metadata", {}) or {}).get("texto", "")
        prompt = f"Query: {query}\n\nTexto: {text}"

        rerank_score = _safe_float(item.get("score"), default=0.0)
        try:
            candidate_embedding = generate_embedding(prompt)
            rerank_score = _cosine_similarity(query_embedding, candidate_embedding)
        except Exception as exc:
            logger.warning(
                "Rerank embedding failed for fragment %s: %s",
                item.get("id_fragmento"),
                exc,
            )

        updated = dict(item)
        updated["rerank_score"] = rerank_score
        reranked.append(updated)

    reranked.sort(key=lambda row: _safe_float(row.get("rerank_score"), 0.0), reverse=True)
    return reranked[:top_k]


def _format_context_items(items: List[Dict]) -> List[str]:
    """Format context items for build_llm_context."""
    lines: List[str] = []
    for entry in items:
        article = entry.get("articulo_ref")
        if article:
            lines.append(str(article))
        lines.append((entry.get("texto") or "").strip())
    return [line for line in lines if line]


def _format_vigencia(vigencia_desde: Optional[str], vigencia_hasta: Optional[str]) -> str:
    """Format vigencia line for LLM context."""
    if vigencia_desde and vigencia_hasta:
        return f"Vigencia: desde {vigencia_desde} hasta {vigencia_hasta}"
    if vigencia_desde and not vigencia_hasta:
        return f"Vigencia: desde {vigencia_desde} (vigente actualmente)"
    if not vigencia_desde and vigencia_hasta:
        return f"Vigencia: hasta {vigencia_hasta}"
    return ""


def build_llm_context(results: List[Dict]) -> str:
    """
    Build structured context text for LLM consumption.

    Args:
        results: Processed search results.

    Returns:
        Formatted context string.
    """
    if not results:
        return "No se encontraron fragmentos relevantes."

    separator = "=" * 60
    sections: List[str] = []

    for idx, result in enumerate(results, start=1):
        metadata = result.get("metadata", {}) or {}
        relevance = _safe_float(result.get("rerank_score", result.get("score", 0.0)), 0.0)

        lines = [separator, f"FRAGMENTO {idx} (relevancia: {relevance:.3f})"]

        id_norma = metadata.get("id_norma")
        norma_url = (
            metadata.get("url_html_consolidada")
            or metadata.get("url_bloque")
            or (f"https://www.boe.es/buscar/act.php?id={id_norma}" if id_norma else None)
        )
        if norma_url:
            lines.append(f"Norma: {norma_url}")

        articulo_ref = result.get("articulo_ref") or metadata.get("articulo_ref")
        if articulo_ref:
            lines.append(str(articulo_ref))

        titulo_bloque = metadata.get("titulo_bloque")
        if titulo_bloque:
            lines.append(f"Bloque: {titulo_bloque}")

        vigencia_line = _format_vigencia(
            metadata.get("vigencia_desde"),
            metadata.get("vigencia_hasta"),
        )
        if vigencia_line:
            lines.append(vigencia_line)

        context_before = result.get("context_before") or []
        if context_before:
            lines.append("")
            lines.append("[CONTEXTO PREVIO]")
            lines.extend(_format_context_items(context_before))

        lines.append("")
        lines.append("[TEXTO PRINCIPAL]")
        main_text = result.get("texto") or metadata.get("texto") or "[Sin texto disponible]"
        lines.append(main_text.strip())

        context_after = result.get("context_after") or []
        if context_after:
            lines.append("")
            lines.append("[CONTEXTO POSTERIOR]")
            lines.extend(_format_context_items(context_after))

        sections.append("\n".join(lines).strip())

    sections.append(separator)
    return "\n\n".join(sections)


def rag_search(
    query: str,
    collection: str = "vigente",
    as_of_date: Optional[date] = None,
    top_k: int = 5,
    expand_context_enabled: bool = True,
    rerank_enabled: bool = True,
    deduplicate_enabled: bool = True,
    context_window: int = 1,
    max_per_norma: int = 3,
    pg_hook=None,
) -> Dict:
    """
    Execute complete RAG retrieval pipeline.

    Args:
        query: User question.
        collection: "vigente" or "historico".
        as_of_date: Reference date for historical search.
        top_k: Final number of results.
        expand_context_enabled: Whether to add adjacent fragments.
        rerank_enabled: Whether to rerank with second pass.
        deduplicate_enabled: Whether to limit repeats per norma.
        context_window: Context expansion window size.
        max_per_norma: Deduplication cap per norma.
        pg_hook: Optional Airflow PostgresHook.

    Returns:
        Dictionary with query, results, context and metadata.
    """
    start_time = time.perf_counter()
    logger.info(
        "Starting rag_search query='%s' collection=%s top_k=%s",
        query,
        collection,
        top_k,
    )

    if collection not in {"vigente", "historico"}:
        raise ValueError("collection must be either 'vigente' or 'historico'")

    if collection == "historico" and as_of_date is None:
        as_of_date = date.today()

    query_embedding = generate_embedding(query)
    initial_limit = max(top_k * 2, top_k, 1)

    if collection == "vigente":
        results = search_vigente_with_text(
            query_embedding=query_embedding,
            limit=initial_limit,
            pg_hook=pg_hook,
        )
    else:
        results = search_historico_with_text(
            query_embedding=query_embedding,
            as_of_date=as_of_date,
            limit=initial_limit,
            pg_hook=pg_hook,
        )
    logger.info("Stage search results: %s", len(results))

    if deduplicate_enabled:
        results = deduplicate_results(results, max_per_norma=max_per_norma)
        logger.info("Stage deduplicate results: %s", len(results))

    if expand_context_enabled:
        results = expand_context(results, window_size=context_window, pg_hook=pg_hook)
        logger.info("Stage context expansion results: %s", len(results))

    if rerank_enabled:
        results = rerank_results(query=query, results=results, top_k=max(top_k, len(results)))
        logger.info("Stage rerank results: %s", len(results))

    final_results = results[:top_k]
    context = build_llm_context(final_results)

    elapsed = time.perf_counter() - start_time
    logger.info("rag_search finished in %.3fs with %s final results", elapsed, len(final_results))

    return {
        "query": query,
        "results": final_results,
        "context": context,
        "metadata": {
            "collection": collection,
            "as_of_date": as_of_date.isoformat() if as_of_date else None,
            "num_results": len(final_results),
            "settings": {
                "top_k": top_k,
                "expand_context_enabled": expand_context_enabled,
                "rerank_enabled": rerank_enabled,
                "deduplicate_enabled": deduplicate_enabled,
                "context_window": context_window,
                "max_per_norma": max_per_norma,
            },
            "timing_seconds": round(elapsed, 4),
        },
    }


def evaluate_search_quality(
    results: List[Dict], expected_normas: Optional[List[str]] = None
) -> Dict[str, float]:
    """
    Compute simple quality metrics for search output.

    Args:
        results: Search results.
        expected_normas: Optional ground truth norma IDs.

    Returns:
        Metrics dictionary.
    """
    scores = [
        _safe_float(item.get("rerank_score", item.get("score", 0.0)), 0.0)
        for item in results
    ]
    norma_ids = [
        (item.get("metadata", {}) or {}).get("id_norma")
        for item in results
        if (item.get("metadata", {}) or {}).get("id_norma")
    ]

    metrics: Dict[str, float] = {
        "diversity": float(len(set(norma_ids))),
        "mean_score": float(np.mean(scores)) if scores else 0.0,
        "min_score": float(np.min(scores)) if scores else 0.0,
        "max_score": float(np.max(scores)) if scores else 0.0,
    }

    if expected_normas is not None:
        expected_set = set(expected_normas)
        found_set = set(norma_ids)
        correct_set = found_set.intersection(expected_set)

        metrics["recall"] = (
            float(len(correct_set) / len(expected_set)) if expected_set else 0.0
        )
        metrics["precision"] = (
            float(len(correct_set) / len(found_set)) if found_set else 0.0
        )

    return metrics
