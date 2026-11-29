"""
FastAPI RAG service for BOE legislation queries.
"""
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from typing import List, Optional, Dict, Any
import os

from database import get_db_connection
from embeddings import generate_embedding, search_vectors
from llm import generate_response

app = FastAPI(
    title="BOE Legislation RAG API",
    description="RAG API for querying Spanish BOE consolidated legislation",
    version="1.0.0"
)

# Configure CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class QueryRequest(BaseModel):
    """Request model for RAG queries."""
    question: str = Field(..., description="The question to ask about BOE legislation")
    max_results: int = Field(default=5, description="Maximum number of context documents to retrieve", ge=1, le=20)
    temperature: float = Field(default=0.7, description="LLM temperature for response generation", ge=0.0, le=2.0)
    mode: str = Field(default="vigente", description="Query mode: 'vigente' (current) or 'historico' (historical)")
    as_of_date: Optional[str] = Field(default=None, description="Date for historical queries (YYYY-MM-DD format)")


class DocumentResult(BaseModel):
    """Model for a single document result."""
    id_fragmento: str
    id_norma: str
    id_bloque: Optional[str]
    titulo_bloque: Optional[str]
    articulo_ref: Optional[str]
    chunk_text: str
    score: float
    vigencia_desde: Optional[str]
    vigencia_hasta: Optional[str]
    url_html_consolidada: Optional[str]
    url_bloque: Optional[str]


class QueryResponse(BaseModel):
    """Response model for RAG queries."""
    answer: str
    sources: List[DocumentResult]
    query: str


class HealthResponse(BaseModel):
    """Health check response."""
    status: str
    services: Dict[str, str]


@app.get("/", tags=["Root"])
async def root():
    """Root endpoint."""
    return {
        "message": "BOE Legislation RAG API",
        "docs": "/docs",
        "health": "/health"
    }


@app.get("/health", response_model=HealthResponse, tags=["Health"])
async def health_check():
    """
    Health check endpoint to verify all services are operational.
    """
    services = {
        "api": "healthy",
        "postgres": "unknown",
        "qdrant": "unknown",
        "ollama": "unknown"
    }
    
    # Check PostgreSQL
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT 1")
        cursor.close()
        conn.close()
        services["postgres"] = "healthy"
    except Exception as e:
        services["postgres"] = f"unhealthy: {str(e)}"
    
    # Check Qdrant
    try:
        from embeddings import get_qdrant_client
        client = get_qdrant_client()
        client.get_collections()
        services["qdrant"] = "healthy"
    except Exception as e:
        services["qdrant"] = f"unhealthy: {str(e)}"
    
    # Check Ollama
    try:
        import requests
        ollama_host = os.getenv('OLLAMA_HOST', 'ollama')
        ollama_port = os.getenv('OLLAMA_PORT', '11434')
        response = requests.get(f"http://{ollama_host}:{ollama_port}/api/tags", timeout=5)
        response.raise_for_status()
        services["ollama"] = "healthy"
    except Exception as e:
        services["ollama"] = f"unhealthy: {str(e)}"
    
    overall_status = "healthy" if all(s == "healthy" for s in services.values()) else "degraded"
    
    return HealthResponse(status=overall_status, services=services)


@app.post("/query", response_model=QueryResponse, tags=["RAG"])
async def query_legislation(request: QueryRequest):
    """
    Query BOE legislation using complete RAG pipeline.

    Pipeline stages:
    1. Validate request and parse dates
    2. Call rag_search() with full pipeline (dedup + context + rerank)
    3. Convert results to API format
    4. Generate LLM response with formatted context
    5. Return structured response
    """
    from datetime import datetime
    import sys

    try:
        # Add Airflow dags path to Python path.
        airflow_dags_path = os.getenv('AIRFLOW_DAGS_PATH', '/opt/airflow/dags')
        if airflow_dags_path not in sys.path:
            sys.path.insert(0, airflow_dags_path)

        # Qdrant compatibility shim: rag_search uses Range for date fields.
        # Newer qdrant-client versions validate float in Range and datetime in DatetimeRange.
        try:
            import qdrant_client.models as qdrant_models
            if hasattr(qdrant_models, 'DatetimeRange'):
                qdrant_models.Range = qdrant_models.DatetimeRange
        except Exception:
            # Let rag_search import fail naturally if qdrant is unavailable.
            pass

        # Import RAG pipeline.
        try:
            import utils.rag_search as rag_search_module
        except ImportError as e:
            raise HTTPException(
                status_code=500,
                detail=f"Failed to import rag_search module. Check AIRFLOW_DAGS_PATH env var. Error: {e}"
            )
        
        # Compatibility shim for historical search filters with newer qdrant-client.
        # Keeps rag_search.py untouched and patches behavior at API runtime.
        if not getattr(rag_search_module, "_historico_compat_patched", False):
            def _search_historico_with_text_compat(query_embedding, as_of_date, limit=5, pg_hook=None):
                client = rag_search_module.get_qdrant_client()
                fetch_limit = max(limit * 10, 50)
                as_of_iso = as_of_date.isoformat()

                rag_search_module.logger.info(
                    "Searching historico collection (compat mode) as_of_date=%s limit=%s fetch_limit=%s",
                    as_of_iso,
                    limit,
                    fetch_limit,
                )

                try:
                    search_result = client.search(
                        collection_name=rag_search_module.QDRANT_COLLECTION_HIST,
                        query_vector=query_embedding,
                        limit=fetch_limit,
                    )
                except Exception as exc:
                    rag_search_module.logger.error(
                        "Qdrant search failed for historico collection: %s",
                        exc,
                        exc_info=True,
                    )
                    raise RuntimeError(f"Failed searching historico collection: {exc}") from exc

                filtered_points = []
                for point in search_result:
                    payload = rag_search_module._extract_result_payload(point)
                    vig_desde = payload.get("vigencia_desde")
                    vig_hasta = payload.get("vigencia_hasta")

                    if vig_desde and str(vig_desde) > as_of_iso:
                        continue
                    if vig_hasta and str(vig_hasta) < as_of_iso:
                        continue

                    filtered_points.append(point)
                    if len(filtered_points) >= limit:
                        break

                base_results = rag_search_module._build_base_results(filtered_points)
                rag_search_module.logger.info("Qdrant historico results (filtered): %s", len(base_results))
                hydrated = rag_search_module._hydrate_results_with_text(base_results, pg_hook=pg_hook)
                rag_search_module.logger.info(
                    "Hydrated historico results with PostgreSQL text: %s",
                    len(hydrated),
                )
                return hydrated

            rag_search_module.search_historico_with_text = _search_historico_with_text_compat
            rag_search_module._historico_compat_patched = True

        rag_search_pipeline = rag_search_module.rag_search

        # Validate mode.
        if request.mode not in ['vigente', 'historico']:
            raise HTTPException(
                status_code=400,
                detail="Invalid mode. Must be 'vigente' or 'historico'"
            )

        # Parse and validate as_of_date for historico mode.
        as_of_date = None
        if request.mode == 'historico':
            if not request.as_of_date:
                raise HTTPException(
                    status_code=400,
                    detail="as_of_date is required for historico mode (format: YYYY-MM-DD)"
                )
            try:
                as_of_date = datetime.strptime(request.as_of_date, '%Y-%m-%d').date()
            except ValueError:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid as_of_date format. Use YYYY-MM-DD"
                )

        # Execute full RAG pipeline.
        rag_result = rag_search_pipeline(
            query=request.question,
            collection=request.mode,
            as_of_date=as_of_date,
            top_k=request.max_results,
            expand_context_enabled=True,
            rerank_enabled=True,
            deduplicate_enabled=True,
            context_window=1,
            max_per_norma=3,
            pg_hook=None
        )

        # Handle empty results.
        if not rag_result['results']:
            return QueryResponse(
                answer="No consta en el contexto proporcionado. No se encontró legislación relevante para su consulta.",
                sources=[],
                query=request.question
            )

        # Convert pipeline results to API response format.
        sources = []
        for result in rag_result['results']:
            metadata = result.get('metadata', {}) or {}
            score = result.get('rerank_score', result.get('score', 0.0))

            sources.append(DocumentResult(
                id_fragmento=result.get('id_fragmento', ''),
                id_norma=metadata.get('id_norma', ''),
                id_bloque=metadata.get('id_bloque'),
                titulo_bloque=metadata.get('titulo_bloque'),
                articulo_ref=result.get('articulo_ref'),
                chunk_text=result.get('texto', ''),
                score=float(score),
                vigencia_desde=metadata.get('vigencia_desde'),
                vigencia_hasta=metadata.get('vigencia_hasta'),
                url_html_consolidada=metadata.get('url_html_consolidada'),
                url_bloque=metadata.get('url_bloque')
            ))

        # Use pre-formatted context from rag_search pipeline.
        context = rag_result['context']

        system_prompt = """Eres un asistente especializado en legislación española del BOE.
Responde la pregunta basándote ÚNICAMENTE en el contexto proporcionado.
Si la información no está en el contexto, responde: "No consta en el contexto proporcionado."
IMPORTANTE: Cita siempre las fuentes específicas (norma, artículo, fecha de vigencia) al responder."""

        answer = generate_response(
            question=request.question,
            context=context,
            temperature=request.temperature,
            system_prompt=system_prompt
        )

        return QueryResponse(
            answer=answer,
            sources=sources,
            query=request.question
        )

    except HTTPException:
        # Re-raise HTTP exceptions as-is.
        raise
    except ImportError as e:
        raise HTTPException(
            status_code=500,
            detail=f"Module import error: {str(e)}. Check AIRFLOW_DAGS_PATH configuration."
        )
    except Exception as e:
        import logging
        logger = logging.getLogger(__name__)
        logger.error(f"Error processing query: {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail=f"Error processing query: {str(e)}"
        )

@app.get("/documents", tags=["Documents"])
async def list_documents(
    limit: int = Query(default=10, ge=1, le=100),
    offset: int = Query(default=0, ge=0)
):
    """
    List recent BOE documents.
    """
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        
        cursor.execute("""
            SELECT 
                boe_id,
                title,
                publication_date,
                document_type,
                department,
                url
            FROM boe_documents
            ORDER BY publication_date DESC
            LIMIT %s OFFSET %s
        """, (limit, offset))
        
        documents = []
        for row in cursor.fetchall():
            documents.append({
                "boe_id": row[0],
                "title": row[1],
                "publication_date": str(row[2]) if row[2] else None,
                "document_type": row[3],
                "department": row[4],
                "url": row[5]
            })
        
        cursor.close()
        conn.close()
        
        return {"documents": documents, "count": len(documents)}
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error retrieving documents: {str(e)}")


@app.get("/documents/{boe_id}", tags=["Documents"])
async def get_document(boe_id: str):
    """
    Get a specific BOE document by ID.
    """
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        
        cursor.execute("""
            SELECT 
                boe_id,
                title,
                summary,
                publication_date,
                document_type,
                department,
                section,
                url,
                pdf_url,
                full_text,
                metadata
            FROM boe_documents
            WHERE boe_id = %s
        """, (boe_id,))
        
        row = cursor.fetchone()
        
        if not row:
            raise HTTPException(status_code=404, detail="Document not found")
        
        document = {
            "boe_id": row[0],
            "title": row[1],
            "summary": row[2],
            "publication_date": str(row[3]) if row[3] else None,
            "document_type": row[4],
            "department": row[5],
            "section": row[6],
            "url": row[7],
            "pdf_url": row[8],
            "full_text": row[9],
            "metadata": row[10]
        }
        
        cursor.close()
        conn.close()
        
        return document
        
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error retrieving document: {str(e)}")


@app.get("/stats", tags=["Statistics"])
async def get_statistics():
    """
    Get statistics about the document collection.
    """
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        
        # Count total documents
        cursor.execute("SELECT COUNT(*) FROM boe_documents")
        total_documents = cursor.fetchone()[0]
        
        # Count total chunks
        cursor.execute("SELECT COUNT(*) FROM document_chunks")
        total_chunks = cursor.fetchone()[0]
        
        # Get date range
        cursor.execute("""
            SELECT MIN(publication_date), MAX(publication_date) 
            FROM boe_documents
        """)
        date_range = cursor.fetchone()
        
        # Get document types distribution
        cursor.execute("""
            SELECT document_type, COUNT(*) 
            FROM boe_documents 
            GROUP BY document_type
            ORDER BY COUNT(*) DESC
            LIMIT 10
        """)
        document_types = [{"type": row[0], "count": row[1]} for row in cursor.fetchall()]
        
        cursor.close()
        conn.close()
        
        return {
            "total_documents": total_documents,
            "total_chunks": total_chunks,
            "date_range": {
                "min": str(date_range[0]) if date_range[0] else None,
                "max": str(date_range[1]) if date_range[1] else None
            },
            "document_types": document_types
        }
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error retrieving statistics: {str(e)}")


