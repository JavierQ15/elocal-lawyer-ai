import { describe, expect, it, vi } from "vitest";
import type { AppServices } from "../src/services";
import { runBuildChunks } from "../src/commands/buildChunks";
import type { UnidadDoc } from "@boe/core/semantic/contracts";
import { deterministicId } from "@boe/core/utils/hash";
import type { MetadataEnrichedDoc } from "../src/metadata/enrich";

const { computeEnrichedMetadataMock } = vi.hoisted(() => ({
  computeEnrichedMetadataMock: vi.fn(),
}));

vi.mock("../src/metadata/enrich", async () => {
  const actual = await vi.importActual<typeof import("../src/metadata/enrich")>(
    "../src/metadata/enrich",
  );
  return {
    ...actual,
    computeEnrichedMetadata: computeEnrichedMetadataMock,
  };
});

function buildUnidadForMetadataCacheTest(): UnidadDoc {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const text = "Articulo 5. Las personas con ELA tendran derecho a revision en 3 meses.";

  return {
    _id: "U-META-1",
    id_unidad: "U-META-1",
    id_norma: "BOE-A-TEST",
    unidad_tipo: "ARTICULO",
    unidad_ref: "Art. 5",
    titulo: "Articulo 5",
    orden: 1,
    fecha_vigencia_desde: now,
    fecha_vigencia_hasta: null,
    fecha_publicacion_mod: null,
    id_norma_modificadora: null,
    texto_plano: text,
    texto_hash: deterministicId([text]),
    n_chars: text.length,
    source: {
      metodo: "merge_bloques",
      bloques_origen: [],
      indice_hash: "idx-hash",
      version_hashes: ["v-hash"],
    },
    metadata: {
      rango_texto: "Ley",
      ambito_texto: "Estatal",
      ambito_codigo: "EST",
      departamento_codigo: "DEP",
      departamento_texto: "Departamento",
      territorio: {
        tipo: "ESTATAL",
        codigo: "ES:STATE",
        nombre: "Espana (Estatal)",
      },
      url_html_consolidada: "https://example.test/norma",
      url_eli: "https://example.test/eli",
      tags: [],
    },
    quality: {
      is_heading_only: false,
      skip_retrieval: false,
      reason: null,
    },
    lineage_key: "lineage-meta-1",
    created_at: now,
    last_seen_at: now,
    is_latest: true,
  };
}

function buildV2Metadata(chunkId: string, hash: string): MetadataEnrichedDoc {
  return {
    chunk_id: chunkId,
    texto_hash: hash,
    entities: {
      laws: [],
      articles: [],
      organizations: [],
      locations: [],
      diseases: ["ELA"],
      person_roles: [],
      boe_ids: [],
      percentages: [],
      deadlines: ["3 meses"],
      amounts: [],
    },
    keywords: ["ela", "3 meses"],
    topics: ["revision de prestaciones", "derechos por enfermedad", "procedimiento de solicitud"],
    legal_concepts: ["plazo de revision", "condicion de enfermedad grave"],
    content_type: "derecho",
    scope_tags: ["proteccion_social"],
    relevance_score: 0.9,
    quality: {
      passed: true,
      warnings: [],
      validator_version: "v2",
    },
    extraction: {
      version: "v2",
      route: "local",
      model: "gemma2:9b-instruct-q4_K_M",
      latency_ms: 100,
      attempts: 1,
      raw_response: "{\"topics\":[],\"legal_concepts\":[]}",
      parse_error: null,
    },
    extracted_at: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("runBuildChunks metadata cache v2", () => {
  it("reuses metadata_enriched when texto_hash is unchanged", async () => {
    const unidad = buildUnidadForMetadataCacheTest();
    const chunkHash = deterministicId([unidad.texto_plano]);
    const chunkId = deterministicId([
      unidad.id_unidad,
      deterministicId(["simple", "1000", "0"]),
      "0",
      chunkHash,
    ]);

    const chunkFindOne = vi.fn(async () => ({
      metadata_enriched: { texto_hash: chunkHash },
    }));
    const chunkUpdateOne = vi.fn(async () => ({ upsertedCount: 0 }));
    const chunkDeleteMany = vi.fn(async () => ({ deletedCount: 0 }));
    const chunkDistinct = vi.fn(async () => []);

    computeEnrichedMetadataMock.mockResolvedValue({
      metadata: buildV2Metadata(chunkId, chunkHash),
      complexity: { complexity: "simple", score: 0.2, reasons: [] },
      parsed: null,
      raw_response: null,
    });

    const services = {
      config: {
        requestConcurrency: 1,
        chunkMethod: "simple",
        chunkSize: 1000,
        chunkOverlap: 0,
      },
      logger: {
        info: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
      },
      db: {
        collection: (name: string) => {
          if (name === "unidades") {
            return {
              find: () => ({
                toArray: async () => [unidad],
              }),
            };
          }

          if (name === "chunks_semanticos") {
            return {
              findOne: chunkFindOne,
              countDocuments: vi.fn(async () => 0),
              updateOne: chunkUpdateOne,
              deleteMany: chunkDeleteMany,
              distinct: chunkDistinct,
            };
          }

          throw new Error(`Unexpected collection: ${name}`);
        },
      },
      dryRun: false,
      client: {} as never,
      fsStore: {} as never,
      repos: {} as never,
    } as unknown as AppServices;

    const stats = await runBuildChunks(services, {
      all: true,
      concurrency: 1,
      method: "simple",
      chunkSize: 1000,
      overlap: 0,
    });

    expect(chunkFindOne).toHaveBeenCalledTimes(1);
    expect(computeEnrichedMetadataMock).not.toHaveBeenCalled();
    expect(chunkUpdateOne).toHaveBeenCalledTimes(1);
    expect(chunkUpdateOne.mock.calls[0]?.[1]?.$set?.metadata_enriched).toBeUndefined();
    expect(stats.metadataCacheHits).toBe(1);
    expect(stats.metadataExtracted).toBe(0);
    expect(stats.metadataFallback).toBe(0);
  });
});
