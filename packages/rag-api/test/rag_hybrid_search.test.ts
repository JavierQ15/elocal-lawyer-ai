import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { RagVectorHit } from "@boe/core/qdrant";
import { registerRagRoutes } from "../src/routes/rag";

function buildHit(input: {
  idChunk: string;
  vectorScore: number;
  score: number;
  text: string;
  diseases?: string[];
  keywords?: string[];
  isGeneral?: boolean;
  relevance?: number;
}): RagVectorHit {
  return {
    idChunk: input.idChunk,
    vectorScore: input.vectorScore,
    score: input.score,
    text: input.text,
    meta: {
      id_unidad: `U-${input.idChunk}`,
      id_norma: "BOE-A-TEST",
      unidad_tipo: "ARTICULO",
      unidad_ref: "Art. 1",
      titulo: "Articulo 1",
      territorio: {
        codigo: "ES:STATE",
        tipo: "ESTATAL",
        nombre: "Espana (Estatal)",
      },
      fecha_vigencia_desde: "2025-01-01T00:00:00.000Z",
      fecha_vigencia_hasta: null,
      url_html_consolidada: "https://example.test",
      url_eli: "https://example.test/eli",
      tags: [],
      enriched: {
        has_enriched_metadata: true,
        entities: {
          laws: [],
          diseases: input.diseases ?? [],
          organizations: [],
        },
        topics: [],
        keywords: input.keywords ?? [],
        content_type: "procedimiento",
        is_general: input.isGeneral ?? false,
        specific_conditions: [],
        relevance_score: input.relevance ?? 0.5,
      },
    },
  };
}

describe("rag hybrid search", () => {
  it("applies disease filter and reranks specific chunks above generic ones", async () => {
    const embed = vi.fn(async () => [0.1, 0.2, 0.3]);
    const qdrantSearch = vi.fn(async () => ({
      qdrantTimeMs: 11,
      results: [
        buildHit({
          idChunk: "chunk-generic",
          vectorScore: 0.91,
          score: 0.91,
          text: "Texto generico de discapacidad sin condicion especifica",
          diseases: [],
          keywords: ["discapacidad"],
          isGeneral: true,
          relevance: 0.2,
        }),
        buildHit({
          idChunk: "chunk-ela",
          vectorScore: 0.62,
          score: 0.62,
          text: "Procedimiento de revision para personas con ELA en 3 meses",
          diseases: ["ELA"],
          keywords: ["ELA", "revision", "3 meses"],
          isGeneral: false,
          relevance: 0.9,
        }),
      ],
    }));

    const app = Fastify();
    await registerRagRoutes(app, {
      embedder: { embed },
      qdrant: { search: qdrantSearch } as never,
      hybridConfig: {
        enabled: true,
        rerank: true,
        queryExpansionEnabled: false,
        fetchMultiplier: 3,
        debugMode: true,
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/rag/search",
      payload: {
        query: "plazo revision ELA",
        scope: "ESTATAL",
        topK: 2,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(qdrantSearch).toHaveBeenCalledTimes(1);
    expect(qdrantSearch.mock.calls[0]?.[0]?.extraMust).toEqual(
      expect.arrayContaining([
        {
          key: "entities_diseases",
          match: { any: ["ELA"] },
        },
      ]),
    );

    const payload = response.json();
    expect(payload.results[0].id_chunk).toBe("chunk-ela");
    expect(payload.results[0].score).toBeGreaterThan(payload.results[0].score_vectorial);

    await app.close();
  });
});
