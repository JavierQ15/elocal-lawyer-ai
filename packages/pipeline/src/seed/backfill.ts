import type { FlowProducer } from "bullmq";
import type IORedis from "ioredis";
import { normalizeCliDateToBoe } from "@boe/core/parsers/dates";
import { parseNormasResponse } from "@boe/core/parsers/parseNormas";
import type { NormaNormalized } from "@boe/core/types";
import { buildBatchId, runPhasedBatch } from "../phasedBatches";
import { parsePositiveInt, type BackfillSeedJobData, type PipelineQueues } from "../queues";
import type { PipelineServices } from "../services";

export interface BackfillSeedResult {
  discovered: number;
  seeded: number;
  enqueued: number;
  duplicateJobs: number;
  batchesProcessed: number;
  semanticFailed: number;
  embeddingFailed: number;
}

function sanitizePositive(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function parseFailRate(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  if (parsed <= 0) {
    return 0;
  }

  if (parsed >= 1) {
    return 1;
  }

  return parsed;
}

function normalizeNormaIds(values: string[] | undefined): string[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const normalized = values
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  return [...new Set(normalized)];
}

function maybeDisableTerritory(
  norma: NormaNormalized,
  normalizeTerritory: boolean,
): NormaNormalized {
  if (normalizeTerritory) {
    return norma;
  }

  return {
    ...norma,
    ambito_codigo: null,
    departamento_codigo: null,
    territorio: {
      tipo: "ESTATAL",
      codigo: "ES:STATE",
      nombre: "España (Estatal)",
    },
  };
}

function buildPlaceholderNorma(idNorma: string): NormaNormalized {
  return {
    id_norma: idNorma,
    titulo: null,
    rango_texto: null,
    departamento_texto: null,
    ambito_texto: null,
    ambito_codigo: "1",
    departamento_codigo: null,
    territorio: {
      tipo: "ESTATAL",
      codigo: "ES:STATE",
      nombre: "España (Estatal)",
    },
    fecha_actualizacion: null,
    fecha_publicacion: null,
    fecha_disposicion: null,
    url_html_consolidada: `https://www.boe.es/buscar/act.php?id=${encodeURIComponent(idNorma)}`,
    raw_item_json: {
      identificador: idNorma,
      seeded_by: "pipeline_backfill_norma_id",
    },
  };
}

async function ensureExplicitNormasInMongo(
  services: PipelineServices,
  normaIds: string[],
): Promise<void> {
  if (normaIds.length === 0) {
    return;
  }

  const now = new Date();

  for (const idNorma of normaIds) {
    const existing = await services.mongo.repos.normas.findById(idNorma);
    if (existing) {
      continue;
    }

    const placeholder = maybeDisableTerritory(
      buildPlaceholderNorma(idNorma),
      services.config.normalizeTerritory,
    );

    await services.mongo.repos.normas.upsertFromDiscover(placeholder, now, false);
    services.logger.warn(
      { id_norma: idNorma },
      "backfill seeded placeholder norma metadata for explicit --norma-id",
    );
  }
}

async function discoverNormaIds(
  services: PipelineServices,
  options: BackfillSeedJobData,
): Promise<string[]> {
  const explicitNormaIds = normalizeNormaIds(options.normaId);
  if (explicitNormaIds.length > 0) {
    await ensureExplicitNormasInMongo(services, explicitNormaIds);
    return explicitNormaIds;
  }

  const from = normalizeCliDateToBoe(options.from);
  const to = normalizeCliDateToBoe(options.to);

  const discoverBatchSize = sanitizePositive(options.batchSize, 200);
  const requestedLimit =
    typeof options.limit === "number" && options.limit > 0 ? options.limit : -1;

  let offset = 0;
  let remaining = requestedLimit;
  const ids: string[] = [];

  while (true) {
    const effectiveLimit =
      requestedLimit === -1 ? discoverBatchSize : Math.min(discoverBatchSize, remaining);

    if (effectiveLimit <= 0) {
      break;
    }

    const payload = await services.boeClient.listNormas({
      from,
      to,
      offset,
      limit: effectiveLimit,
      query: options.query,
    });

    const parsed = parseNormasResponse(payload);
    if (parsed.length === 0) {
      break;
    }

    const now = new Date();
    for (const norma of parsed) {
      const normaForUpsert = maybeDisableTerritory(
        norma,
        services.config.normalizeTerritory,
      );
      await services.mongo.repos.normas.upsertFromDiscover(normaForUpsert, now, false);
      ids.push(norma.id_norma);

      if (requestedLimit !== -1) {
        remaining -= 1;
        if (remaining <= 0) {
          break;
        }
      }
    }

    offset += parsed.length;

    if (parsed.length < effectiveLimit) {
      break;
    }

    if (requestedLimit !== -1 && remaining <= 0) {
      break;
    }
  }

  return [...new Set(ids)];
}

export async function runBackfillSeed(
  services: PipelineServices,
  deps: {
    connection: IORedis;
    flowProducer: FlowProducer;
    queues: Pick<PipelineQueues, "build" | "index">;
  },
  options: BackfillSeedJobData,
): Promise<BackfillSeedResult> {
  const discoveredNormaIds = await discoverNormaIds(services, options);
  const batchSize = sanitizePositive(options.batchSize, 200);
  const toleranceFailRate = parseFailRate(process.env.BATCH_TOLERANCE_FAIL_RATE, 0);
  const barrierPollMs = parsePositiveInt(process.env.PIPELINE_BATCH_BARRIER_POLL_MS, 2000);
  const warmupTimeoutMs = parsePositiveInt(process.env.PIPELINE_WARMUP_TIMEOUT_MS, 120000);
  const lockTtlMs = parsePositiveInt(process.env.GPU_LOCK_TTL_MS, 30000);
  const lockWaitTimeoutMs = parsePositiveInt(process.env.GPU_LOCK_WAIT_TIMEOUT_MS, 120000);
  const lockRetryDelayMs = parsePositiveInt(process.env.GPU_LOCK_RETRY_DELAY_MS, 500);

  const result: BackfillSeedResult = {
    discovered: discoveredNormaIds.length,
    seeded: 0,
    enqueued: 0,
    duplicateJobs: 0,
    batchesProcessed: 0,
    semanticFailed: 0,
    embeddingFailed: 0,
  };

  services.logger.info(
    {
      discovered: discoveredNormaIds.length,
      batchSize,
      forceResetStages: options.forceResetStages,
      mode: Array.isArray(options.normaId) && options.normaId.length > 0 ? "explicit_norma_id" : "discover",
      from: options.from,
      to: options.to,
      limit: options.limit,
      normaIdCount: options.normaId?.length ?? 0,
      toleranceFailRate,
    },
    "backfill seed started",
  );

  for (let start = 0; start < discoveredNormaIds.length; start += batchSize) {
    const batch = discoveredNormaIds.slice(start, start + batchSize);
    const batchIndex = Math.floor(start / batchSize);
    const batchId = buildBatchId("backfill", batchIndex, batch);
    const now = new Date();

    await services.mongo.repos.syncState.ensureNormasPending(batch, now, false, {
      forceResetStages: options.forceResetStages,
    });

    const batchResult = await runPhasedBatch({
      services,
      deps,
      batchId,
      normaIds: batch,
      trigger: "backfill",
      toleranceFailRate,
      barrierPollMs,
      warmupTimeoutMs,
      lockTtlMs,
      lockWaitTimeoutMs,
      lockRetryDelayMs,
    });

    result.seeded += batch.length;
    result.enqueued += batchResult.semantic.enqueued + batchResult.embedding.enqueued;
    result.duplicateJobs += batchResult.semantic.duplicate + batchResult.embedding.duplicate;
    result.semanticFailed += batchResult.semantic.failedCount;
    result.embeddingFailed += batchResult.embedding.failedCount;
    result.batchesProcessed += 1;

    services.logger.info(
      {
        batchId,
        batchIndex,
        batchSize: batch.length,
        seeded: result.seeded,
        enqueued: result.enqueued,
        duplicateJobs: result.duplicateJobs,
        semanticFailed: result.semanticFailed,
        embeddingFailed: result.embeddingFailed,
        total: discoveredNormaIds.length,
      },
      "backfill seed batch completed",
    );
  }

  services.logger.info({ result }, "backfill seed completed");
  return result;
}
