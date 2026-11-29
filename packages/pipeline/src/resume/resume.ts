import type { FlowProducer } from "bullmq";
import type IORedis from "ioredis";
import type { SyncStateDoc } from "@boe/core/db/repositories";
import { buildBatchId, runPhasedBatch } from "../phasedBatches";
import { parsePositiveInt, type PipelineQueues, type ResumeSeedJobData } from "../queues";
import type { PipelineServices } from "../services";

export interface ResumeSeedResult {
  candidates: number;
  reseeded: number;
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

export async function runResumeSeed(
  services: PipelineServices,
  deps: {
    connection: IORedis;
    flowProducer: FlowProducer;
    queues: Pick<PipelineQueues, "build" | "index">;
  },
  options: ResumeSeedJobData,
): Promise<ResumeSeedResult> {
  const syncStateCollection = services.mongo.db.collection<SyncStateDoc>("sync_state");
  const batchSize = sanitizePositive(options.batchSize, 200);
  const toleranceFailRate = parseFailRate(process.env.BATCH_TOLERANCE_FAIL_RATE, 0);
  const barrierPollMs = parsePositiveInt(process.env.PIPELINE_BATCH_BARRIER_POLL_MS, 2000);
  const warmupTimeoutMs = parsePositiveInt(process.env.PIPELINE_WARMUP_TIMEOUT_MS, 120000);
  const lockTtlMs = parsePositiveInt(process.env.GPU_LOCK_TTL_MS, 30000);
  const lockWaitTimeoutMs = parsePositiveInt(process.env.GPU_LOCK_WAIT_TIMEOUT_MS, 120000);
  const lockRetryDelayMs = parsePositiveInt(process.env.GPU_LOCK_RETRY_DELAY_MS, 500);

  const query = {
    $or: [
      { status: { $in: ["pending", "failed", "running"] as const } },
      { "stages.index.status": { $ne: "ok" as const } },
    ],
  };

  const cursor = syncStateCollection
    .find(query, { projection: { _id: 0, id_norma: 1 } })
    .sort({ last_seen_at: 1, id_norma: 1 });

  if (typeof options.limit === "number" && options.limit > 0) {
    cursor.limit(options.limit);
  }

  const candidates = await cursor.toArray();

  const result: ResumeSeedResult = {
    candidates: candidates.length,
    reseeded: 0,
    enqueued: 0,
    duplicateJobs: 0,
    batchesProcessed: 0,
    semanticFailed: 0,
    embeddingFailed: 0,
  };

  services.logger.info(
    {
      candidates: candidates.length,
      batchSize,
      limit: options.limit,
      toleranceFailRate,
    },
    "resume seed started",
  );

  for (let start = 0; start < candidates.length; start += batchSize) {
    const batchDocs = candidates.slice(start, start + batchSize);
    const batchIds = batchDocs.map((doc) => doc.id_norma);
    const batchIndex = Math.floor(start / batchSize);
    const batchId = buildBatchId("resume", batchIndex, batchIds);

    await services.mongo.repos.syncState.ensureNormasPending(
      batchIds,
      new Date(),
      false,
      { forceResetStages: false },
    );

    const batchResult = await runPhasedBatch({
      services,
      deps,
      batchId,
      normaIds: batchIds,
      trigger: "resume",
      toleranceFailRate,
      barrierPollMs,
      warmupTimeoutMs,
      lockTtlMs,
      lockWaitTimeoutMs,
      lockRetryDelayMs,
    });

    result.reseeded += batchIds.length;
    result.enqueued += batchResult.semantic.enqueued + batchResult.embedding.enqueued;
    result.duplicateJobs += batchResult.semantic.duplicate + batchResult.embedding.duplicate;
    result.semanticFailed += batchResult.semantic.failedCount;
    result.embeddingFailed += batchResult.embedding.failedCount;
    result.batchesProcessed += 1;

    services.logger.info(
      {
        batchId,
        batchIndex,
        batchSize: batchIds.length,
        reseeded: result.reseeded,
        enqueued: result.enqueued,
        duplicateJobs: result.duplicateJobs,
        semanticFailed: result.semanticFailed,
        embeddingFailed: result.embeddingFailed,
      },
      "resume seed batch completed",
    );
  }

  services.logger.info({ result }, "resume seed completed");
  return result;
}
