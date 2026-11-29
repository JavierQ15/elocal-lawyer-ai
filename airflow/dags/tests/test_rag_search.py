"""Tests for the rag_search module."""
from datetime import date
import os
import sys

import pytest

# Make `utils.*` importable from airflow/dags.
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from utils import rag_search as rag_search_module
from utils.rag_search import build_llm_context, deduplicate_results, rag_search


def _mock_result(
    score: float = 0.9,
    id_fragmento: str = "frag-1",
    id_norma: str = "BOE-A-001",
    texto: str = "Texto de ejemplo",
):
    return {
        "score": score,
        "texto": texto,
        "id_fragmento": id_fragmento,
        "articulo_ref": "Articulo 5",
        "ordinal": 5,
        "metadata": {
            "id_fragmento": id_fragmento,
            "id_norma": id_norma,
            "id_version": "v1",
            "titulo_bloque": "Titulo ejemplo",
            "url_html_consolidada": "https://example.com",
            "vigencia_desde": "2018-05-25",
            "vigencia_hasta": None,
        },
    }


def test_deduplicate():
    """Results are limited per norma while preserving order."""
    results = [
        _mock_result(score=0.95, id_fragmento="f1", id_norma="BOE-A-001"),
        _mock_result(score=0.90, id_fragmento="f2", id_norma="BOE-A-001"),
        _mock_result(score=0.85, id_fragmento="f3", id_norma="BOE-A-001"),
        _mock_result(score=0.80, id_fragmento="f4", id_norma="BOE-A-002"),
    ]

    deduped = deduplicate_results(results, max_per_norma=2)

    assert len(deduped) == 3
    norma_ids = [row["metadata"]["id_norma"] for row in deduped]
    assert norma_ids == ["BOE-A-001", "BOE-A-001", "BOE-A-002"]


def test_build_context_empty():
    """Empty results return a deterministic fallback message."""
    context = build_llm_context([])
    assert "No se encontraron fragmentos relevantes." in context


def test_build_context_with_results():
    """Context formatting includes mandatory sections and source metadata."""
    results = [_mock_result()]
    context = build_llm_context(results)

    assert "FRAGMENTO 1" in context
    assert "[TEXTO PRINCIPAL]" in context
    assert "Texto de ejemplo" in context
    assert "Norma:" in context
    assert "vigente actualmente" in context


def test_rag_search_vigente(monkeypatch):
    """Basic vigente pipeline returns expected response structure."""
    monkeypatch.setattr(rag_search_module, "generate_embedding", lambda _: [0.1, 0.2, 0.3])
    monkeypatch.setattr(
        rag_search_module,
        "search_vigente_with_text",
        lambda query_embedding, limit, pg_hook=None: [_mock_result()],
    )
    monkeypatch.setattr(
        rag_search_module,
        "expand_context",
        lambda results, window_size=1, pg_hook=None: results,
    )
    monkeypatch.setattr(
        rag_search_module,
        "rerank_results",
        lambda query, results, top_k=5: results,
    )

    result = rag_search(
        query="proteccion de datos personales",
        collection="vigente",
        top_k=3,
        deduplicate_enabled=True,
        expand_context_enabled=True,
        rerank_enabled=True,
    )

    assert "query" in result
    assert "results" in result
    assert "context" in result
    assert len(result["results"]) <= 3
    assert result["metadata"]["collection"] == "vigente"


def test_rag_search_historico(monkeypatch):
    """Historical mode propagates as_of_date in metadata."""
    monkeypatch.setattr(rag_search_module, "generate_embedding", lambda _: [0.1, 0.2, 0.3])
    monkeypatch.setattr(
        rag_search_module,
        "search_historico_with_text",
        lambda query_embedding, as_of_date, limit, pg_hook=None: [_mock_result()],
    )
    monkeypatch.setattr(
        rag_search_module,
        "expand_context",
        lambda results, window_size=1, pg_hook=None: results,
    )
    monkeypatch.setattr(
        rag_search_module,
        "rerank_results",
        lambda query, results, top_k=5: results,
    )

    result = rag_search(
        query="derecho al olvido",
        collection="historico",
        as_of_date=date(2020, 1, 1),
        top_k=3,
    )

    assert result["metadata"]["collection"] == "historico"
    assert result["metadata"]["as_of_date"] == "2020-01-01"


def test_rag_search_collection_validation():
    """Invalid collections raise ValueError."""
    with pytest.raises(ValueError):
        rag_search(query="test", collection="invalid")
