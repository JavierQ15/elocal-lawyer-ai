import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveEnvPath } from "../src/env/index";

describe("resolveEnvPath", () => {
  it("finds .env walking up from package directory", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "boe-env-test-"));
    const packageDir = join(baseDir, "packages", "builder");
    mkdirSync(packageDir, { recursive: true });
    const envPath = join(baseDir, ".env");
    writeFileSync(envPath, "FOO=bar\n", "utf8");

    const previous = process.env.DOTENV_CONFIG_PATH;
    delete process.env.DOTENV_CONFIG_PATH;

    try {
      expect(resolveEnvPath({ cwd: packageDir })).toBe(envPath);
    } finally {
      if (previous === undefined) {
        delete process.env.DOTENV_CONFIG_PATH;
      } else {
        process.env.DOTENV_CONFIG_PATH = previous;
      }
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("prefers DOTENV_CONFIG_PATH when provided", () => {
    const previous = process.env.DOTENV_CONFIG_PATH;
    process.env.DOTENV_CONFIG_PATH = "C:\\custom\\.env";

    try {
      expect(resolveEnvPath({ cwd: process.cwd() })).toBe("C:\\custom\\.env");
    } finally {
      if (previous === undefined) {
        delete process.env.DOTENV_CONFIG_PATH;
      } else {
        process.env.DOTENV_CONFIG_PATH = previous;
      }
    }
  });
});
