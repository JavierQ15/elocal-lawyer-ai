import "@boe/core/env/bootstrap";
import { Worker } from "bullmq";
import {
  JOB_NAMES,
  QUEUE_NAMES,
  createRedisConnection,
  parsePositiveInt,
  type BuildQueueJobData,
  type NormaStageJobData,
} from "../queues";
import { closePipelineServices, createPipelineServices } from "../services";
import { runWorkspaceNodeScript } from "../subprocess";
import type { SyncStageName } from "@boe/core/db/repositories";
import { getOllamaBaseUrlsFromEnv } from "@boe/core/llm/endpoints";
import { enforceGpuModeOrDelay } from "../gpuMode";

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function resolveBuildCommand(jobName: string, idNorma: string): {
  stage: SyncStageName;
  args: string[];
} {
  if (jobName === JOB_NAMES.buildUnidadesNorma) {
    return {
      stage: "build_units",
      args: [
        "build-unidades",
        "--only-norma",
        idNorma,
        "--concurrency",
        "1",
        "--fail-on-errors",
      ],
    };
  }

  if (jobName === JOB_NAMES.buildChunksNorma) {
    return {
      stage: "build_chunks",
      args: [
        "build-chunks",
        "--only-norma",
        idNorma,
        "--fail-on-errors",
      ],
    };
  }

  throw new Error(`Unexpected job name in ${QUEUE_NAMES.build}: ${jobName}`);
}

function requiresSemanticMode(jobName: string): boolean {
  return (
    jobName === JOB_NAMES.buildUnidadesNorma ||
    jobName === JOB_NAMES.buildChunksNorma ||
    jobName === JOB_NAMES.warmupSemantic
  );
}

async function runSemanticWarmup(): Promise<{ model: string; base_url: string; latency_ms: number }> {
  const baseUrls = getOllamaBaseUrlsFromEnv().map((value) => normalizeBaseUrl(value));
  const model = process.env.OLLAMA_MODEL ?? "gemma2:9b-instruct-q4_K_M";
  const timeoutMs = parsePositiveInt(
    process.env.OLLAMA_WARMUP_TIMEOUT_MS,
    parsePositiveInt(
      process.env.PIPELINE_WARMUP_TIMEOUT_MS,
      parsePositiveInt(process.env.OLLAMA_TIMEOUT_MS, 15000),
    ),
  );
  const numPredict = Math.max(8, parsePositiveInt(process.env.OLLAMA_WARMUP_NUM_PREDICT, 16));
  const errorsByEndpoint: string[] = [];

  for (const baseUrl of baseUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();

    try {
      const response = await fetch(`${baseUrl}/api/generate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          prompt: "warmup semantic",
          stream: false,
          keep_alive: process.env.OLLAMA_WARMUP_KEEP_ALIVE ?? "30m",
          options: {
            temperature: 0,
            num_predict: numPredict,
            num_ctx: 512,
            stop: ["\n\n\n"],
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Semantic warm-up failed (${response.status}): ${body.slice(0, 300)}`);
      }

      const payload = (await response.json()) as { response?: string };
      if (!payload.response || payload.response.trim().length === 0) {
        throw new Error("Semantic warm-up returned empty response");
      }

      return {
        model,
        base_url: baseUrl,
        latency_ms: Date.now() - started,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errorsByEndpoint.push(`${baseUrl}: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  if (errorsByEndpoint.length > 0) {
    throw new Error(`Semantic warm-up failed on all endpoints: ${errorsByEndpoint.join(" | ")}`);
  }

  throw new Error("Semantic warm-up failed: no OLLAMA endpoints configured");
}

async function main(): Promise<void> {
  const verbose = process.argv.includes("--verbose") || process.argv.includes("-v");
  const services = await createPipelineServices({ verbose });
  const connection = createRedisConnection();

  const concurrency = parsePositiveInt(
    process.env.SEMANTIC_CONCURRENCY,
    parsePositiveInt(process.env.PIPELINE_CONCURRENCY_BUILD, 4),
  );
  const blockDelayMs = parsePositiveInt(process.env.MODE_BLOCK_DELAY_MS, 10000);
  const rateLimitMax = parsePositiveInt(process.env.PIPELINE_BUILD_RATE_LIMIT_MAX, 0);
  const rateLimitDuration = parsePositiveInt(
    process.env.PIPELINE_BUILD_RATE_LIMIT_DURATION_MS,
    1000,
  );

  const worker = new Worker<BuildQueueJobData>(
    QUEUE_NAMES.build,
    async (job, token) => {
      if (requiresSemanticMode(job.name)) {
        if (!token) {
          throw new Error("Missing BullMQ token when enforcing semantic gpu mode");
        }

        await enforceGpuModeOrDelay({
          connection,
          queue: QUEUE_NAMES.build,
          job,
          token,
          requiredMode: "semantic",
          delayMs: blockDelayMs,
          logger: services.logger,
        });
      }

      if (job.name === JOB_NAMES.warmupSemantic) {
        const data = await runSemanticWarmup();
        services.logger.info(
          {
            queue: QUEUE_NAMES.build,
            jobId: job.id,
            name: job.name,
            ...data,
          },
          "semantic warm-up completed",
        );
        return {
          warmup: "semantic",
          ...data,
        };
      }

      const idNorma = (job.data as NormaStageJobData | undefined)?.id_norma;
      if (!idNorma) {
        throw new Error(`${job.name} job missing id_norma`);
      }

      const command = resolveBuildCommand(job.name, idNorma);
      const state = await services.mongo.repos.syncState.findByNorma(idNorma);
      const stageState = state?.stages[command.stage];
      if (stageState?.status === "ok") {
        return {
          id_norma: idNorma,
          stage: command.stage,
          skipped: true,
          reason: "already_processed",
        };
      }

      await services.mongo.repos.syncState.markStageStart(
        idNorma,
        command.stage,
        new Date(),
        false,
      );

      try {
        await runWorkspaceNodeScript("packages/builder/dist/index.js", command.args);

        await services.mongo.repos.syncState.markStageSuccess(
          idNorma,
          command.stage,
          new Date(),
          false,
          { completeNorma: false },
        );

        return {
          id_norma: idNorma,
          stage: command.stage,
          skipped: false,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await services.mongo.repos.syncState.markStageFailure(
          idNorma,
          command.stage,
          message,
          new Date(),
          false,
        );

        throw error;
      }
    },
    {
      connection,
      concurrency,
      limiter: rateLimitMax > 0 ? { max: rateLimitMax, duration: rateLimitDuration } : undefined,
    },
  );

  worker.on("completed", (job) => {
    services.logger.info(
      {
        queue: QUEUE_NAMES.build,
        jobId: job.id,
        name: job.name,
        id_norma: (job.data as Partial<NormaStageJobData> | undefined)?.id_norma,
      },
      "build job completed",
    );
  });

  worker.on("failed", (job, error) => {
    services.logger.error(
      {
        queue: QUEUE_NAMES.build,
        jobId: job?.id,
        name: job?.name,
        id_norma: (job?.data as Partial<NormaStageJobData> | undefined)?.id_norma,
        err: error?.message,
      },
      "build job failed",
    );
  });

  services.logger.info(
    {
      queue: QUEUE_NAMES.build,
      concurrency,
      blockDelayMs,
      rateLimitMax,
      rateLimitDuration,
    },
    "worker-build started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    services.logger.info({ signal }, "worker-build shutting down");

    await worker.close();
    await connection.quit();
    await closePipelineServices(services);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
