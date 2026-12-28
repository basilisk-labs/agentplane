import { readFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { defineCheck, runScriptMain } from "../lib/script-runtime.mjs";

const ROOT = process.cwd();

function boundedInteger(name, fallback, { min, max }) {
  const raw = process.env[name] ?? String(fallback);
  if (!/^\d+$/u.test(raw)) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

// All exact-version checks share one budget, including time spent inside npm.
const READINESS_MS = 10 * 60_000;
const MAX_ATTEMPTS = boundedInteger("AGENTPLANE_PUBLISH_SMOKE_ATTEMPTS", 120, {
  min: 1,
  max: 120,
});
const DELAY_MS = boundedInteger("AGENTPLANE_PUBLISH_SMOKE_DELAY_MS", 5000, {
  min: 0,
  max: 60_000,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPackageInfo(packageJsonPath) {
  const raw = await readFile(packageJsonPath, "utf8");
  const parsed = JSON.parse(raw);
  return { name: parsed.name, version: parsed.version };
}

function parseSpecs(argv) {
  const specs = [];
  for (let idx = 0; idx < argv.length; idx += 1) {
    const token = argv[idx];
    if (token !== "--spec") continue;
    const value = argv[idx + 1];
    if (!value) throw new Error("Missing value for --spec");
    const at = value.lastIndexOf("@");
    if (at <= 0 || at === value.length - 1) {
      throw new Error(`Invalid --spec '${value}'. Expected <name>@<version>.`);
    }
    specs.push({ name: value.slice(0, at), version: value.slice(at + 1) });
    idx += 1;
  }
  return specs;
}

function npmViewVersion(spec, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["view", spec, "version"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      timeout,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else if (
        !signal &&
        /^(?:npm (?:error|ERR!) code E404|package is being processed)\s*$/imu.test(stderr)
      ) {
        resolve(null);
      } else {
        reject(new Error(stderr.trim() || `npm view failed for ${spec} (${signal ?? code})`));
      }
    });
  });
}

async function assertPublished(name, version, deadline) {
  const spec = `${name}@${version}`;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const reported = await npmViewVersion(spec, remaining);
    if (performance.now() >= deadline) break;
    if (reported !== null) {
      if (reported !== version) throw new Error(`npm returned version '${reported}' for ${spec}`);
      process.stdout.write(`ok: ${spec} is visible in npm registry\n`);
      return;
    }
    if (attempt === MAX_ATTEMPTS) break;
    const delay = Math.min(DELAY_MS, Math.ceil(deadline - performance.now()));
    process.stdout.write(
      `retry ${attempt}/${MAX_ATTEMPTS}: ${spec} not visible yet; waiting ${delay}ms\n`,
    );
    await sleep(delay);
  }
  throw new Error(`publish smoke failed for ${spec}: npm visibility limit reached`);
}

const main = defineCheck({
  name: "check-published-packages",
  parseArgs: parseSpecs,
  async check({ options: specs }) {
    const targets =
      specs.length > 0
        ? specs
        : [
            await readPackageInfo(path.join(ROOT, "packages", "core", "package.json")),
            await readPackageInfo(path.join(ROOT, "packages", "recipes", "package.json")),
            await readPackageInfo(path.join(ROOT, "packages", "agentplane", "package.json")),
          ];

    const deadline = performance.now() + READINESS_MS;
    for (const target of targets) {
      await assertPublished(target.name, target.version, deadline);
    }
  },
});

runScriptMain(main);
