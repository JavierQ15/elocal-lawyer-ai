import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config as dotenvConfig } from "dotenv";

let cachedLoadedEnvPath: string | null | undefined;

export interface LoadEnvFromWorkspaceOptions {
  cwd?: string;
  fileName?: string;
  override?: boolean;
}

function buildAncestorDirs(startDir: string): string[] {
  const dirs: string[] = [];
  let current = resolve(startDir);

  while (true) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return dirs;
}

export function resolveEnvPath(options: LoadEnvFromWorkspaceOptions = {}): string | null {
  const explicitPath = process.env.DOTENV_CONFIG_PATH?.trim();
  if (explicitPath && explicitPath.length > 0) {
    return explicitPath;
  }

  const fileName = options.fileName ?? ".env";
  const searchFrom = options.cwd ?? process.cwd();

  const dirs = buildAncestorDirs(searchFrom);
  for (const dir of dirs) {
    const candidate = join(dir, fileName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function loadEnvFromWorkspace(options: LoadEnvFromWorkspaceOptions = {}): string | null {
  if (cachedLoadedEnvPath !== undefined) {
    return cachedLoadedEnvPath;
  }

  const envPath = resolveEnvPath(options);
  const override = options.override ?? false;

  if (envPath) {
    dotenvConfig({ path: envPath, override });
    if (!process.env.DOTENV_CONFIG_PATH) {
      process.env.DOTENV_CONFIG_PATH = envPath;
    }
    cachedLoadedEnvPath = envPath;
    return envPath;
  }

  dotenvConfig({ override });
  cachedLoadedEnvPath = null;
  return null;
}
