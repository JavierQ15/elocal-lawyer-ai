import "@boe/core/env/bootstrap";
import { computeEnrichedMetadata } from "../metadata/enrich";

interface SyntheticChunk {
  chunk_id: string;
  texto: string;
}

const SYNTHETIC_CHUNKS: SyntheticChunk[] = [
  {
    chunk_id: "BOE-A-2021-21653::u001::c001",
    texto:
      "La prestacion por cuidado de menor con enfermedad grave podra reconocerse cuando el trabajador reduzca su jornada. El plazo maximo de resolucion sera de 30 dias y se aplicara un 75% de la base reguladora.",
  },
  {
    chunk_id: "BOE-A-2023-10000::u010::c003",
    texto:
      "En Ceuta y Melilla, la TGSS podra establecer exenciones de cotizacion en el Mecanismo RED para trabajadores autonomos conforme al Real Decreto-ley 2/2024.",
  },
  {
    chunk_id: "BOE-A-2024-8888::u021::c002",
    texto:
      "Disposicion adicional primera. Las personas con ELA y grado de discapacidad igual o superior al 33 por ciento tendran prioridad en el acceso a prestaciones de dependencia.",
  },
  {
    chunk_id: "BOE-A-2020-5555::u111::c007",
    texto:
      "Art. 12. El INSS resolvera las solicitudes de pension de jubilacion en 90 dias, salvo que concurran causas excepcionales debidamente motivadas por el organo competente.",
  },
];

async function main(): Promise<void> {
  if (!process.env.OLLAMA_TIMEOUT_MS) {
    process.env.OLLAMA_TIMEOUT_MS = "5000";
  }

  for (const chunk of SYNTHETIC_CHUNKS) {
    const computed = await computeEnrichedMetadata(chunk, {
      warn: () => undefined,
    });

    const report = {
      chunk_id: chunk.chunk_id,
      route: computed.metadata.extraction.route,
      parse_error: computed.metadata.extraction.parse_error,
      quality: computed.metadata.quality,
      entities: computed.metadata.entities,
      keywords: computed.metadata.keywords,
      raw_response: computed.raw_response,
      parsed: computed.parsed,
      topics: computed.metadata.topics,
      legal_concepts: computed.metadata.legal_concepts,
      content_type: computed.metadata.content_type,
      scope_tags: computed.metadata.scope_tags,
      relevance_score: computed.metadata.relevance_score,
    };

    console.log("=".repeat(100));
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
