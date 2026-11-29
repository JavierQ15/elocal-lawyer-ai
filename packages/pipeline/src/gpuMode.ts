import { DelayedError, type Job } from "bullmq";
import type IORedis from "ioredis";
import { sleep } from "./queueMetrics";

export type GpuMode = "semantic" | "embedding";

export interface GpuModeState {
  gpu_mode: GpuMode;
  mode_epoch: number;
  updated_at: string;
  loaded_model: string | null;
}

export interface GpuModeMetrics {
  blocked_by_mode_total: number;
  blocked_by_mode_semantic: number;
  blocked_by_mode_embedding: number;
}

export interface GpuLockLease {
  ownerId: string;
  ttlMs: number;
  renew(): Promise<boolean>;
  release(): Promise<boolean>;
}

const GPU_MODE_STATE_KEY = "pipeline:gpu_mode";
const GPU_MODE_LOCK_KEY = "pipeline:gpu_lock";
const GPU_MODE_EPOCH_KEY = "pipeline:gpu_mode_epoch";
const GPU_MODE_METRICS_KEY = "pipeline:gpu_mode_metrics";
const DEFAULT_GPU_MODE: GpuMode = "semantic";

function normalizeMode(raw: string | null | undefined): GpuMode | null {
  if (raw === "semantic" || raw === "embedding") {
    return raw;
  }
  return null;
}

function normalizePositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function getModeFieldName(mode: GpuMode): keyof GpuModeMetrics {
  return mode === "semantic"
    ? "blocked_by_mode_semantic"
    : "blocked_by_mode_embedding";
}

async function compareAndPExpire(
  connection: IORedis,
  key: string,
  expectedValue: string,
  ttlMs: number,
): Promise<boolean> {
  const result = await connection.eval(
    `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("PEXPIRE", KEYS[1], ARGV[2])
      end
      return 0
    `,
    1,
    key,
    expectedValue,
    String(ttlMs),
  );

  return result === 1;
}

async function compareAndDelete(
  connection: IORedis,
  key: string,
  expectedValue: string,
): Promise<boolean> {
  const result = await connection.eval(
    `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      end
      return 0
    `,
    1,
    key,
    expectedValue,
  );

  return result === 1;
}

export function getGpuModeLockHeartbeatMs(ttlMs: number): number {
  return Math.max(1000, Math.floor(ttlMs / 3));
}

export function getGpuModeDefault(): GpuMode {
  const envValue = process.env.GPU_MODE_DEFAULT?.trim().toLowerCase();
  const normalized = normalizeMode(envValue);
  return normalized ?? DEFAULT_GPU_MODE;
}

export async function readGpuModeState(connection: IORedis): Promise<GpuModeState> {
  const row = await connection.hgetall(GPU_MODE_STATE_KEY);
  const mode = normalizeMode(row.gpu_mode) ?? getGpuModeDefault();

  const rawEpoch = Number.parseInt(row.mode_epoch ?? "0", 10);
  const modeEpoch = Number.isFinite(rawEpoch) && rawEpoch >= 0 ? rawEpoch : 0;

  return {
    gpu_mode: mode,
    mode_epoch: modeEpoch,
    updated_at: row.updated_at ?? new Date(0).toISOString(),
    loaded_model:
      typeof row.loaded_model === "string" && row.loaded_model.trim().length > 0
        ? row.loaded_model
        : null,
  };
}

export async function setGpuMode(
  connection: IORedis,
  mode: GpuMode,
  loadedModel: string | null = null,
): Promise<GpuModeState> {
  const epoch = await connection.incr(GPU_MODE_EPOCH_KEY);
  const nowIso = new Date().toISOString();

  const payload: Record<string, string> = {
    gpu_mode: mode,
    mode_epoch: String(epoch),
    updated_at: nowIso,
  };

  if (loadedModel && loadedModel.trim().length > 0) {
    payload.loaded_model = loadedModel.trim();
  } else {
    payload.loaded_model = "";
  }

  await connection.hset(GPU_MODE_STATE_KEY, payload);

  return {
    gpu_mode: mode,
    mode_epoch: epoch,
    updated_at: nowIso,
    loaded_model: payload.loaded_model.length > 0 ? payload.loaded_model : null,
  };
}

export async function acquireGpuLock(args: {
  connection: IORedis;
  ownerId: string;
  ttlMs: number;
  waitTimeoutMs: number;
  retryDelayMs: number;
}): Promise<GpuLockLease> {
  const ttlMs = normalizePositiveInt(args.ttlMs, 30000);
  const waitTimeoutMs = normalizePositiveInt(args.waitTimeoutMs, 120000);
  const retryDelayMs = normalizePositiveInt(args.retryDelayMs, 500);
  const startedAt = Date.now();

  while (true) {
    const acquired = await args.connection.set(
      GPU_MODE_LOCK_KEY,
      args.ownerId,
      "PX",
      ttlMs,
      "NX",
    );

    if (acquired === "OK") {
      return {
        ownerId: args.ownerId,
        ttlMs,
        renew: () => compareAndPExpire(args.connection, GPU_MODE_LOCK_KEY, args.ownerId, ttlMs),
        release: () => compareAndDelete(args.connection, GPU_MODE_LOCK_KEY, args.ownerId),
      };
    }

    if (Date.now() - startedAt >= waitTimeoutMs) {
      throw new Error(
        `Unable to acquire gpu_lock within ${waitTimeoutMs}ms (owner=${args.ownerId})`,
      );
    }

    await sleep(retryDelayMs);
  }
}

export async function readGpuModeMetrics(connection: IORedis): Promise<GpuModeMetrics> {
  const row = await connection.hgetall(GPU_MODE_METRICS_KEY);

  const asCounter = (value: string | undefined): number => {
    const parsed = Number.parseInt(value ?? "0", 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return 0;
    }
    return parsed;
  };

  return {
    blocked_by_mode_total: asCounter(row.blocked_by_mode_total),
    blocked_by_mode_semantic: asCounter(row.blocked_by_mode_semantic),
    blocked_by_mode_embedding: asCounter(row.blocked_by_mode_embedding),
  };
}

export async function markBlockedByMode(
  connection: IORedis,
  mode: GpuMode,
): Promise<void> {
  const modeField = getModeFieldName(mode);
  await connection.hincrby(GPU_MODE_METRICS_KEY, "blocked_by_mode_total", 1);
  await connection.hincrby(GPU_MODE_METRICS_KEY, modeField, 1);
}

export async function enforceGpuModeOrDelay(args: {
  connection: IORedis;
  queue: string;
  job: Job;
  token: string;
  requiredMode: GpuMode;
  delayMs: number;
  logger: {
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
}): Promise<void> {
  const state = await readGpuModeState(args.connection);
  if (state.gpu_mode === args.requiredMode) {
    return;
  }

  await markBlockedByMode(args.connection, args.requiredMode);

  const delayMs = normalizePositiveInt(args.delayMs, 8000);
  const delayedUntil = Date.now() + delayMs;
  await args.job.moveToDelayed(delayedUntil, args.token);

  args.logger.warn(
    {
      queue: args.queue,
      jobId: args.job.id,
      name: args.job.name,
      expected_mode: args.requiredMode,
      current_mode: state.gpu_mode,
      mode_epoch: state.mode_epoch,
      block_delay_ms: delayMs,
    },
    "blocked_by_mode",
  );

  throw new DelayedError();
}
