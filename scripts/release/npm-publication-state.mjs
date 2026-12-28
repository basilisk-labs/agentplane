import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseReleaseSemver } from "../lib/release-semver.mjs";

const version = process.argv[2];
if (!parseReleaseSemver(version)) throw new Error("Missing release version");

const observed = process.argv[3]
  ? JSON.parse(readFileSync(process.argv[3], "utf8")).observations
  : [];

// All three packages already exist. Only a successful inventory can prove absence.
// A fresh cache prevents npm from falling back to stale metadata on a failed request.
const cache = mkdtempSync(path.join(tmpdir(), "npm-publication-"));
try {
  const states = ["@agentplaneorg/core", "@agentplaneorg/recipes", "agentplane"].map((name) => {
    const raw = execFileSync(
      "npm",
      [
        "view",
        name,
        "name",
        "versions",
        "dist-tags",
        "--json",
        "--registry=https://registry.npmjs.org/",
        "--cache",
        cache,
        "--fetch-retries=0",
      ],
      { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
    );
    const data = JSON.parse(raw);
    const versions = data.versions;
    if (
      data.error !== undefined ||
      data.name !== name ||
      !Array.isArray(versions) ||
      !versions.every((v) => typeof v === "string" && parseReleaseSemver(v)?.raw === v) ||
      !versions.includes(data["dist-tags"]?.latest) ||
      !Object.values(data["dist-tags"]).every((v) => versions.includes(v))
    ) {
      throw new Error("Invalid npm inventory for " + name);
    }
    const present = versions.includes(version);
    if (
      !present &&
      observed.some(
        (entry) =>
          entry.version === version &&
          (entry.source === `npm:${name}` || entry.source === `github-release:v${version}`),
      )
    ) {
      throw new Error("Missing previously observed release: " + name);
    }
    return present;
  });
  process.stdout.write(states.join(" "));
} finally {
  rmSync(cache, { recursive: true, force: true });
}
