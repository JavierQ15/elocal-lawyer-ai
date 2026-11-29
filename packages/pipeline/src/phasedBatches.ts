import type { FlowProducer, Queue } from "bullmq";
import type IORedis from "ioredis";
import type { Db } from "mongodb";
import type { SyncStageName, SyncStageStatus } from "@boe/core/db/repositories";
import { deterministicId } from "@boe/core/utils/hash";
import { enqueueNormaFlow, PIPELINE_STAGE_ORDER } from "./flows";
import {
  JOB_NAMES,
  type NormaStageJobData,
  type PipelineStage,
  type PipelineQueues,
  type WarmupJobData,
} from "./queues";
import type { PipelineServices } from "./services";
import { sleep } from "./queueMetrics";
import {
  acquireGpuLock,
  getGpuModeLockHeartbeatMs,
  readGpuModeMetrics,
  setGpuMode,
} from "./gpuMode";

type Trigger = NormaStageJobData["trigger"];
type BatchStatus = "semantic_running" | "semantic_done" | "embedding_running" | "done";

interface SyncStateStageLite {
  status?: unknown;
  last_started_at?: unknown;
  last_finished_at?: unknown;
}

interface SyncStateLiteDoc {
  id_norma: string;
  stages?: Partial<Record<SyncStageName, SyncStateStageLite>>;
  attempts?: Partial<Record<SyncStageName, number>>;
}

interface PhaseCounters {
  doneCount: number;
  failedCount: number;
  pendingCount: number;
  failRate: number;
  retries: number;
  avgLatencyMs: number;
}

interface EnqueueCounters {
  enqueued: number;
  duplicate: number;
  skipped: number;
}

export interface BatchPhaseResult {
  batch_id: string;
  total_items: number;
  semantic: PhaseCounters & EnqueueCounters;
  embedding: PhaseCounters & EnqueueCounters;
  mode_epoch_semantic: number;
  mode_epoch_embedding: number;
  blocked_by_mode_total: number;
}

export interface RunPhasedBatchInput {
  services: PipelineServices;
  deps: {
    connection: IORedis;
    flowProducer: FlowProducer;
    queues: Pick<PipelineQueues, "build" | "index">;
  };
  batchId: string;
  normaIds: string[];
  trigger: Trigger;
  toleranceFailRate: number;
  barrierPollMs: number;
  warmupTimeoutMs: number;
  lockTtlMs: number;
  lockWaitTimeoutMs: number;
  lockRetryDelayMs: number;
}

interface BatchStateSnapshot {
  batch_id: string;
  total_items: number;
  semantic_done_count: number;
  semantic_failed_count: number;
  embedding_done_count: number;
  embedding_failed_count: number;
  status: BatchStatus;
  semantic_started_at: string | null;
  semantic_finished_at: string | null;
  embedding_started_at: string | null;
  embedding_finished_at: string | null;
  updated_at: string | null;
}

const BATCH_STATE_PREFIX = "pipeline:batch_state:";

function batchStateKey(batchId: string): string {
  return `${BATCH_STATE_PREFIX}${batchId}`;
}

function normalizeStageStatus(raw: unknown): SyncStageStatus {
  if (raw === "pending" || raw === "running" || raw === "ok" || raw === "failed") {
    return raw;
  }

  if (raw === "error") {
    return "failed";
  }

  return "pending";
}

function toDateOrNull(raw: unknown): Date | null {
  if (raw instanceof Date) {
    return raw;
  }
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return null;
}

function parseSafeInt(raw: unknown, fallback = 0): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.floor(raw);
  }
  if (typeof raw === "string") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function normalizeFailRate(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  if (raw > 1) {
    return 1;
  }
  return raw;
}

function normalizeStatus(raw: string | null | undefined): BatchStatus {
  if (
    raw === "semantic_running" ||
    raw === "semantic_done" ||
    raw === "embedding_running" ||
    raw === "done"
  ) {
    return raw;
  }
  return "semantic_running";
}

function getStageStatus(
  doc: SyncStateLiteDoc | undefined,
  stage: SyncStageName,
): SyncStageStatus {
  const raw = doc?.stages?.[stage]?.status;
  return normalizeStageStatus(raw);
}

function getStageDurationMs(
  doc: SyncStateLiteDoc | undefined,
  stage: SyncStageName,
): number | null {
  const row = doc?.stages?.[stage];
  if (!row) {
    return null;
  }

  const startedAt = toDateOrNull(row.last_started_at);
  const finishedAt = toDateOrNull(row.last_finished_at);
  if (!startedAt || !finishedAt) {
    return null;
  }

  const diff = finishedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(diff) || diff < 0) {
    return null;
  }

  return diff;
}

function getStageAttempts(
  doc: SyncStateLiteDoc | undefined,
  stage: SyncStageName,
): number {
  return parseSafeInt(doc?.attempts?.[stage], 0);
}

function semanticItemState(doc: SyncStateLiteDoc | undefined): "done" | "failed" | "pending" {
  if (getStageStatus(doc, "build_chunks") === "ok") {
    return "done";
  }

  const hasFailure =
    getStageStatus(doc, "sync") === "failed" ||
    getStageStatus(doc, "build_units") === "failed" ||
    getStageStatus(doc, "build_chunks") === "failed";

  return hasFailure ? "failed" : "pending";
}

function embeddingItemState(doc: SyncStateLiteDoc | undefined): "done" | "failed" | "pending" {
  const indexStatus = getStageStatus(doc, "index");
  if (indexStatus === "ok") {
    return "done";
  }
  if (indexStatus === "failed") {
    return "failed";
  }
  return "pending";
}

function pickStartStage(doc: SyncStateLiteDoc | undefined): PipelineStage | null {
  for (const stage of PIPELINE_STAGE_ORDER) {
    const status = getStageStatus(doc, stage);
    if (status !== "ok") {
      return stage;
    }
  }
  return null;
}

function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const total = values.reduce((acc, value) => acc + value, 0);
  return Math.round(total / values.length);
}

async function loadSyncStateMap(
  db: Db,
  normaIds: string[],
): Promise<Map<string, SyncStateLiteDoc>> {
  if (normaIds.length === 0) {
    return new Map<string, SyncStateLiteDoc>();
  }

  const rows = await db
    .collection<SyncStateLiteDoc>("sync_state")
    .find(
      { id_norma: { $in: normaIds } },
      {
        projection: {
          _id: 0,
          id_norma: 1,
          stages: 1,
          attempts: 1,
        },
      },
    )
    .toArray();

  return new Map(rows.map((row) => [row.id_norma, row]));
}

async function readBatchState(
  connection: IORedis,
  batchId: string,
): Promise<BatchStateSnapshot | null> {
  const row = await connection.hgetall(batchStateKey(batchId));
  if (Object.keys(row).length === 0) {
    return null;
  }

  return {
    batch_id: batchId,
    total_items: parseSafeInt(row.total_items, 0),
    semantic_done_count: parseSafeInt(row.semantic_done_count, 0),
    semantic_failed_count: parseSafeInt(row.semantic_failed_count, 0),
    embedding_done_count: parseSafeInt(row.embedding_done_count, 0),
    embedding_failed_count: parseSafeInt(row.embedding_failed_count, 0),
    status: normalizeStatus(row.status),
    semantic_started_at: row.semantic_started_at || null,
    semantic_finished_at: row.semantic_finished_at || null,
    embedding_started_at: row.embedding_started_at || null,
    embedding_finished_at: row.embedding_finished_at || null,
    updated_at: row.updated_at || null,
  };
}

async function patchBatchState(
  connection: IORedis,
  batchId: string,
  patch: Record<string, string | number | null | undefined>,
): Promise<void> {
  const payload: Record<string, string> = {
    updated_at: new Date().toISOString(),
  };

  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) {
      payload[key] = "";
      continue;
    }
    payload[key] = String(value);
  }

  await connection.hset(batchStateKey(batchId), payload);
}

async function ensureBatchState(
  connection: IORedis,
  batchId: string,
  totalItems: number,
): Promise<BatchStateSnapshot> {
  const existing = await readBatchState(connection, batchId);
  if (existing) {
    return existing;
  }

  await patchBatchState(connection, batchId, {
    total_items: totalItems,
    semantic_done_count: 0,
    semantic_failed_count: 0,
    embedding_done_count: 0,
    embedding_failed_count: 0,
    status: "semantic_running",
    semantic_started_at: null,
    semantic_finished_at: null,
    embedding_started_at: null,
    embedding_finished_at: null,
  });

  return (
    (await readBatchState(connection, batchId)) ?? {
      batch_id: batchId,
      total_items: totalItems,
      semantic_done_count: 0,
      semantic_failed_count: 0,
      embedding_done_count: 0,
      embedding_failed_count: 0,
      status: "semantic_running",
      semantic_started_at: null,
      semantic_finished_at: null,
      embedding_started_at: null,
      embedding_finished_at: null,
      updated_at: new Date().toISOString(),
    }
  );
}

async function enqueueWarmupAndWait(args: {
  queue: Queue<WarmupJobData>;
  jobName: string;
  phase: WarmupJobData["phase"];
  batchId: string;
  modeEpoch: number;
  timeoutMs: number;
  logger: PipelineServices["logger"];
}): Promise<void> {
  const job = await args.queue.add(
    args.jobName,
    {
      batch_id: args.batchId,
      phase: args.phase,
    },
    {
      jobId: `${args.jobName}__${args.batchId}__${args.modeEpoch}`,
      attempts: 1,
      removeOnComplete: 100,
      removeOnFail: false,
    },
  );

  const deadline = Date.now() + Math.max(1000, args.timeoutMs);
  while (true) {
    const state = await job.getState();
    if (state === "completed") {
      return;
    }

    if (state === "failed") {
      throw new Error(`Warm-up job failed for phase=${args.phase}: ${job.failedReason ?? "unknown"}`);
    }

    if (Date.now() >= deadline) {
      throw new Error(`Warm-up timeout for phase=${args.phase} after ${args.timeoutMs}ms`);
    }

    await sleep(500);
  }
}

async function enqueueSemanticFlows(args: {
  db: Db;
  flowProducer: FlowProducer;
  normaIds: string[];
  trigger: Trigger;
}): Promise<EnqueueCounters> {
  const map = await loadSyncStateMap(args.db, args.normaIds);
  const stats: EnqueueCounters = {
    enqueued: 0,
    duplicate: 0,
    skipped: 0,
  };

  for (const idNorma of args.normaIds) {
    const startStage = pickStartStage(map.get(idNorma));
    if (startStage === null || startStage === "index") {
      stats.skipped += 1;
      continue;
    }

    const result = await enqueueNormaFlow(args.flowProducer, {
      idNorma,
      trigger: args.trigger,
      startFromStage: startStage,
      endAtStage: "build_chunks",
    });

    if (result.enqueued) {
      stats.enqueued += 1;
    } else if (result.reason === "duplicate") {
      stats.duplicate += 1;
    }
  }

  return stats;
}

async function enqueueEmbeddingFlows(args: {
  db: Db;
  flowProducer: FlowProducer;
  normaIds: string[];
  trigger: Trigger;
}): Promise<EnqueueCounters> {
  const map = await loadSyncStateMap(args.db, args.normaIds);
  const stats: EnqueueCounters = {
    enqueued: 0,
    duplicate: 0,
    skipped: 0,
  };

  for (const idNorma of args.normaIds) {
    const indexStatus = getStageStatus(map.get(idNorma), "index");
    if (indexStatus === "ok") {
      stats.skipped += 1;
      continue;
    }

    const result = await enqueueNormaFlow(args.flowProducer, {
      idNorma,
      trigger: args.trigger,
      startFromStage: "index",
      endAtStage: "index",
    });

    if (result.enqueued) {
      stats.enqueued += 1;
    } else if (result.reason === "duplicate") {
      stats.duplicate += 1;
    }
  }

  return stats;
}

async function computeSemanticCounters(
  db: Db,
  normaIds: string[],
): Promise<PhaseCounters> {
  const map = await loadSyncStateMap(db, normaIds);
  let doneCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let retries = 0;
  const latencies: number[] = [];

  for (const idNorma of normaIds) {
    const doc = map.get(idNorma);
    const state = semanticItemState(doc);
    if (state === "done") {
      doneCount += 1;
      const latencyMs = getStageDurationMs(doc, "build_chunks");
      if (latencyMs !== null) {
        latencies.push(latencyMs);
      }
    } else if (state === "failed") {
      failedCount += 1;
    } else {
      pendingCount += 1;
    }

    retries += Math.max(getStageAttempts(doc, "build_chunks") - 1, 0);
  }

  return {
    doneCount,
    failedCount,
    pendingCount,
    failRate: normalizeFailRate(failedCount / Math.max(1, normaIds.length)),
    retries,
    avgLatencyMs: average(latencies),
  };
}

async function computeEmbeddingCounters(
  db: Db,
  normaIds: string[],
): Promise<PhaseCounters> {
  const map = await loadSyncStateMap(db, normaIds);
  let doneCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let retries = 0;
  const latencies: number[] = [];

  for (const idNorma of normaIds) {
    const doc = map.get(idNorma);
    const state = embeddingItemState(doc);
    if (state === "done") {
      doneCount += 1;
      const latencyMs = getStageDurationMs(doc, "index");
      if (latencyMs !== null) {
        latencies.push(latencyMs);
      }
    } else if (state === "failed") {
      failedCount += 1;
    } else {
      pendingCount += 1;
    }

    retries += Math.max(getStageAttempts(doc, "index") - 1, 0);
  }

  return {
    doneCount,
    failedCount,
    pendingCount,
    failRate: normalizeFailRate(failedCount / Math.max(1, normaIds.length)),
    retries,
    avgLatencyMs: average(latencies),
  };
}

async function waitSemanticBarrier(args: {
  db: Db;
  connection: IORedis;
  batchId: string;
  normaIds: string[];
  toleranceFailRate: number;
  pollMs: number;
}): Promise<PhaseCounters> {
  while (true) {
    const counters = await computeSemanticCounters(args.db, args.normaIds);

    await patchBatchState(args.connection, args.batchId, {
      semantic_done_count: counters.doneCount,
      semantic_failed_count: counters.failedCount,
      status: "semantic_running",
    });

    if (counters.pendingCount === 0) {
      if (counters.failRate <= args.toleranceFailRate) {
        return counters;
      }

      throw new Error(
        `Semantic barrier exceeded failure tolerance: fail_rate=${counters.failRate.toFixed(
          4,
        )} tolerance=${args.toleranceFailRate.toFixed(4)}`,
      );
    }

    await sleep(args.pollMs);
  }
}

async function waitEmbeddingBarrier(args: {
  db: Db;
  connection: IORedis;
  batchId: string;
  normaIds: string[];
  toleranceFailRate: number;
  pollMs: number;
}): Promise<PhaseCounters> {
  while (true) {
    const counters = await computeEmbeddingCounters(args.db, args.normaIds);

    await patchBatchState(args.connection, args.batchId, {
      embedding_done_count: counters.doneCount,
      embedding_failed_count: counters.failedCount,
      status: "embedding_running",
    });

    if (counters.pendingCount === 0) {
      if (counters.failRate <= args.toleranceFailRate) {
        return counters;
      }

      throw new Error(
        `Embedding barrier exceeded failure tolerance: fail_rate=${counters.failRate.toFixed(
          4,
        )} tolerance=${args.toleranceFailRate.toFixed(4)}`,
      );
    }

    await sleep(args.pollMs);
  }
}

function startLockHeartbeat(args: {
  lock: Awaited<ReturnType<typeof acquireGpuLock>>;
  logger: PipelineServices["logger"];
}): { stop: () => void; isLockLost: () => boolean } {
  let stopped = false;
  let lockLost = false;
  const heartbeatMs = getGpuModeLockHeartbeatMs(args.lock.ttlMs);

  const timer = setInterval(() => {
    if (stopped || lockLost) {
      return;
    }

    void args.lock.renew().then((renewed) => {
      if (renewed) {
        return;
      }
      lockLost = true;
      args.logger.error(
        {
          owner: args.lock.ownerId,
        },
        "gpu_lock heartbeat lost ownership",
      );
    }).catch((error) => {
      lockLost = true;
      args.logger.error(
        {
          owner: args.lock.ownerId,
          err: error instanceof Error ? error.message : String(error),
        },
        "gpu_lock heartbeat failed",
      );
    });
  }, heartbeatMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    isLockLost: () => lockLost,
  };
}

function assertLockAlive(isLockLost: () => boolean): void {
  if (!isLockLost()) {
    return;
  }
  throw new Error("gpu_lock lost while processing phased batch");
}

export function buildBatchId(
  trigger: Trigger,
  batchIndex: number,
  normaIds: string[],
): string {
  const hash = deterministicId([
    trigger,
    String(batchIndex),
    ...normaIds,
  ]).slice(0, 16);
  return `${trigger}_${String(batchIndex).padStart(6, "0")}_${hash}`;
}

export async function runPhasedBatch(
  input: RunPhasedBatchInput,
): Promise<BatchPhaseResult> {
  const totalItems = input.normaIds.length;
  await ensureBatchState(input.deps.connection, input.batchId, totalItems);

  const lockOwner = `orchestrator:${process.pid}:${input.batchId}`;
  const lock = await acquireGpuLock({
    connection: input.deps.connection,
    ownerId: lockOwner,
    ttlMs: input.lockTtlMs,
    waitTimeoutMs: input.lockWaitTimeoutMs,
    retryDelayMs: input.lockRetryDelayMs,
  });

  const heartbeat = startLockHeartbeat({
    lock,
    logger: input.services.logger,
  });

  try {
    const currentState = await readBatchState(input.deps.connection, input.batchId);
    if (currentState?.status === "done") {
      const semanticCounters = await computeSemanticCounters(
        input.services.mongo.db,
        input.normaIds,
      );
      const embeddingCounters = await computeEmbeddingCounters(
        input.services.mongo.db,
        input.normaIds,
      );
      const modeMetrics = await readGpuModeMetrics(input.deps.connection);

      return {
        batch_id: input.batchId,
        total_items: totalItems,
        semantic: { ...semanticCounters, enqueued: 0, duplicate: 0, skipped: totalItems },
        embedding: { ...embeddingCounters, enqueued: 0, duplicate: 0, skipped: totalItems },
        mode_epoch_semantic: 0,
        mode_epoch_embedding: 0,
        blocked_by_mode_total: modeMetrics.blocked_by_mode_total,
      };
    }

    await patchBatchState(input.deps.connection, input.batchId, {
      status: "semantic_running",
      semantic_started_at: currentState?.semantic_started_at ?? new Date().toISOString(),
    });

    const semanticModel = process.env.OLLAMA_MODEL?.trim() || null;
    const semanticMode = await setGpuMode(input.deps.connection, "semantic", semanticModel);
    input.services.logger.info(
      {
        batch_id: input.batchId,
        mode: semanticMode.gpu_mode,
        mode_epoch: semanticMode.mode_epoch,
        loaded_model: semanticMode.loaded_model,
      },
      "gpu_mode changed",
    );

    assertLockAlive(heartbeat.isLockLost);
    await enqueueWarmupAndWait({
      queue: input.deps.queues.build as Queue<WarmupJobData>,
      jobName: JOB_NAMES.warmupSemantic,
      phase: "semantic",
      batchId: input.batchId,
      modeEpoch: semanticMode.mode_epoch,
      timeoutMs: input.warmupTimeoutMs,
      logger: input.services.logger,
    });

    const semanticEnqueue = await enqueueSemanticFlows({
      db: input.services.mongo.db,
      flowProducer: input.deps.flowProducer,
      normaIds: input.normaIds,
      trigger: input.trigger,
    });

    assertLockAlive(heartbeat.isLockLost);
    const semanticCounters = await waitSemanticBarrier({
      db: input.services.mongo.db,
      connection: input.deps.connection,
      batchId: input.batchId,
      normaIds: input.normaIds,
      toleranceFailRate: input.toleranceFailRate,
      pollMs: input.barrierPollMs,
    });

    await patchBatchState(input.deps.connection, input.batchId, {
      status: "semantic_done",
      semantic_done_count: semanticCounters.doneCount,
      semantic_failed_count: semanticCounters.failedCount,
      semantic_finished_at: new Date().toISOString(),
    });

    const embeddingModel = process.env.EMBEDDINGS_MODEL?.trim() || null;
    const embeddingMode = await setGpuMode(input.deps.connection, "embedding", embeddingModel);
    input.services.logger.info(
      {
        batch_id: input.batchId,
        mode: embeddingMode.gpu_mode,
        mode_epoch: embeddingMode.mode_epoch,
        loaded_model: embeddingMode.loaded_model,
      },
      "gpu_mode changed",
    );

    await patchBatchState(input.deps.connection, input.batchId, {
      status: "embedding_running",
      embedding_started_at: currentState?.embedding_started_at ?? new Date().toISOString(),
    });

    assertLockAlive(heartbeat.isLockLost);
    await enqueueWarmupAndWait({
      queue: input.deps.queues.index as Queue<WarmupJobData>,
      jobName: JOB_NAMES.warmupEmbedding,
      phase: "embedding",
      batchId: input.batchId,
      modeEpoch: embeddingMode.mode_epoch,
      timeoutMs: input.warmupTimeoutMs,
      logger: input.services.logger,
    });

    const embeddingEnqueue = await enqueueEmbeddingFlows({
      db: input.services.mongo.db,
      flowProducer: input.deps.flowProducer,
      normaIds: input.normaIds,
      trigger: input.trigger,
    });

    assertLockAlive(heartbeat.isLockLost);
    const embeddingCounters = await waitEmbeddingBarrier({
      db: input.services.mongo.db,
      connection: input.deps.connection,
      batchId: input.batchId,
      normaIds: input.normaIds,
      toleranceFailRate: input.toleranceFailRate,
      pollMs: input.barrierPollMs,
    });

    await patchBatchState(input.deps.connection, input.batchId, {
      status: "done",
      embedding_done_count: embeddingCounters.doneCount,
      embedding_failed_count: embeddingCounters.failedCount,
      embedding_finished_at: new Date().toISOString(),
    });

    const modeMetrics = await readGpuModeMetrics(input.deps.connection);

    input.services.logger.info(
      {
        batch_id: input.batchId,
        total_items: totalItems,
        semantic: {
          ...semanticCounters,
          ...semanticEnqueue,
        },
        embedding: {
          ...embeddingCounters,
          ...embeddingEnqueue,
        },
        blocked_by_mode_total: modeMetrics.blocked_by_mode_total,
        blocked_by_mode_semantic: modeMetrics.blocked_by_mode_semantic,
        blocked_by_mode_embedding: modeMetrics.blocked_by_mode_embedding,
      },
      "batch phases completed",
    );

    return {
      batch_id: input.batchId,
      total_items: totalItems,
      semantic: {
        ...semanticCounters,
        ...semanticEnqueue,
      },
      embedding: {
        ...embeddingCounters,
        ...embeddingEnqueue,
      },
      mode_epoch_semantic: semanticMode.mode_epoch,
      mode_epoch_embedding: embeddingMode.mode_epoch,
      blocked_by_mode_total: modeMetrics.blocked_by_mode_total,
    };
  } finally {
    heartbeat.stop();
    await lock.release();
  }
}
