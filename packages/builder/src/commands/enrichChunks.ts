import pLimit from "p-limit";
import { Command } from "commander";
import type { Filter } from "mongodb";
import type { AppServices } from "../services";
import type { ChunkSemanticoDoc } from "@boe/core/semantic/contracts";
import { getOllamaBaseUrlsFromEnv } from "@boe/core/llm/endpoints";
import {
  computeEnrichedMetadata,
} from "../metadata/enrich";

export interface EnrichChunksOptions {
  onlyNorma?: string[];
  limit?: number;
  concurrency?: number;
  batchSize?: number;
  force?: boolean;
}

interface EnrichChunksStats {
  seen: number;
  updated: number;
  wouldUpdate: number;
  cacheHits: number;
  extracted: number;
  fallback: number;
  skippedDryRun: number;
}

function parseOptionalInt(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid integer value: ${value}`);
  }
  return parsed;
}

function resolveSemanticConcurrency(explicit: number | undefined, baseConcurrency: number): number {
  if (typeof explicit === "number" && explicit > 0) {
    return explicit;
  }

  const endpointCount = Math.max(1, getOllamaBaseUrlsFromEnv().length);
  return Math.max(1, baseConcurrency * endpointCount);
}

export async function runEnrichChunks(
  services: AppServices,
  options: EnrichChunksOptions,
): Promise<EnrichChunksStats> {
  const stats: EnrichChunksStats = {
    seen: 0,
    updated: 0,
    wouldUpdate: 0,
    cacheHits: 0,
    extracted: 0,
    fallback: 0,
    skippedDryRun: 0,
  };

  const chunksCollection = services.db.collection<ChunkSemanticoDoc>("chunks_semanticos");

  const query: Filter<ChunkSemanticoDoc> = {};
  if (options.onlyNorma && options.onlyNorma.length > 0) {
    query.id_norma = { $in: options.onlyNorma };
  }

  const cursor = chunksCollection.find(query).sort({ id_norma: 1, id_unidad: 1, chunk_index: 1 });
  if (options.limit && options.limit > 0) {
    cursor.limit(options.limit);
  }

  const concurrency = resolveSemanticConcurrency(
    options.concurrency,
    services.config.requestConcurrency,
  );
  const batchSize = options.batchSize ?? parseOptionalInt(process.env.METADATA_BATCH_SIZE ?? "50");
  const limiter = pLimit(concurrency);
  const batch: ChunkSemanticoDoc[] = [];

  async function flushBatch(items: ChunkSemanticoDoc[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    await Promise.all(
      items.map((chunk) =>
        limiter(async () => {
          stats.seen += 1;

          if (services.dryRun) {
            stats.skippedDryRun += 1;
            stats.wouldUpdate += 1;
            return;
          }

          if (!options.force) {
            if (chunk.metadata_enriched?.texto_hash === chunk.texto_hash) {
              stats.cacheHits += 1;
              return;
            }
          }

          const computed = await computeEnrichedMetadata(
            {
              chunk_id: chunk._id,
              texto: chunk.texto,
            },
            services.logger,
          );

          await chunksCollection.updateOne(
            { _id: chunk._id },
            {
              $set: {
                metadata_enriched: computed.metadata,
                last_seen_at: new Date(),
              },
            },
          );

          stats.updated += 1;
          if (computed.metadata.quality.passed) {
            stats.extracted += 1;
          } else {
            stats.fallback += 1;
          }
        }),
      ),
    );
  }

  for await (const chunk of cursor) {
    batch.push(chunk);
    if (batch.length >= batchSize) {
      await flushBatch(batch.splice(0, batch.length));
    }
  }

  await flushBatch(batch.splice(0, batch.length));

  services.logger.info(
    {
      stats,
      dryRun: services.dryRun,
    },
    "enrich-chunks completed",
  );

  return stats;
}

export function registerEnrichChunksCommand(
  program: Command,
  getServices: () => Promise<AppServices>,
): void {
  program
    .command("enrich-chunks")
    .description("Enriquece metadata_enriched (v2) para chunks_semanticos")
    .option("--only-norma <ids...>", "Lista de id_norma")
    .option("--limit <number>", "Limite maximo de chunks", parseOptionalInt)
    .option("--concurrency <number>", "Concurrencia", parseOptionalInt)
    .option("--batch-size <number>", "Tamano de lote", parseOptionalInt)
    .option("--force", "Recalcula metadata aunque exista y hash no cambie")
    .action(async (cmdOptions: EnrichChunksOptions) => {
      const services = await getServices();
      await runEnrichChunks(services, cmdOptions);
    });
}
