import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/generate-release-distribution.mjs");
const tempRoots: string[] = [];

async function makeTempRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "agentplane-release-distribution-"));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (!root) continue;
    await rm(root, { recursive: true, force: true });
  }
});

describe("generate-release-distribution script", () => {
  it("embeds Bun platform assets in the release distribution manifest", async () => {
    const outDir = path.join(await makeTempRoot(), "distribution");

    await execFileAsync(
      "node",
      [
        SCRIPT_PATH,
        "--out",
        outDir,
        "--version",
        "1.2.3",
        "--tag",
        "v1.2.3",
        "--sha",
        "abc123",
        "--standalone-check-mode",
      ],
      { cwd: process.cwd() },
    );

    const manifest = JSON.parse(
      await readFile(path.join(outDir, "release-distribution.json"), "utf8"),
    ) as {
      platformAssets: {
        name: string;
        kind: string;
        platform: string;
        arch: string;
        installStrategy: string;
        entrypoint: string;
      }[];
      releaseAssets: { name: string; kind: string }[];
      bunAssets: {
        name: string;
        kind: string;
        platform: string;
        arch: string;
        installStrategy: string;
        entrypoint: string;
      }[];
      externalChannelSwitchGate: {
        defaultInstallStrategy: string;
        candidateInstallStrategy: string;
        bunDefaultEligible: boolean;
        requiredEvidence: string[];
      };
    };
    const checksums = await readFile(path.join(outDir, "SHA256SUMS"), "utf8");
    const installSh = await readFile(path.join(outDir, "install.sh"), "utf8");
    const installPs1 = await readFile(path.join(outDir, "install.ps1"), "utf8");

    expect(manifest.platformAssets).toHaveLength(5);
    expect(manifest.platformAssets).toContainEqual(
      expect.objectContaining({
        name: "agentplane-bun-v1.2.3-darwin-arm64.tar.gz",
        kind: "bun_executable",
        platform: "darwin",
        arch: "arm64",
        installStrategy: "bun_single_file_executable",
        entrypoint: "bin/agentplane",
      }),
    );
    expect(manifest.platformAssets).toContainEqual(
      expect.objectContaining({
        name: "agentplane-bun-v1.2.3-win32-x64.zip",
        kind: "bun_executable",
        platform: "win32",
        arch: "x64",
        installStrategy: "bun_single_file_executable",
        entrypoint: "bin/agentplane.exe",
      }),
    );
    expect(manifest.releaseAssets.map((asset) => asset.name)).not.toContain(
      "standalone-assets.json",
    );
    expect(manifest.releaseAssets.map((asset) => asset.name)).toContain("bun-assets.json");
    expect(manifest.bunAssets).toHaveLength(5);
    expect(manifest.bunAssets).toContainEqual(
      expect.objectContaining({
        name: "agentplane-bun-v1.2.3-darwin-arm64.tar.gz",
        kind: "bun_executable",
        platform: "darwin",
        arch: "arm64",
        installStrategy: "bun_single_file_executable",
        entrypoint: "bin/agentplane",
      }),
    );
    expect(manifest.bunAssets).toContainEqual(
      expect.objectContaining({
        name: "agentplane-bun-v1.2.3-win32-x64.zip",
        kind: "bun_executable",
        platform: "win32",
        arch: "x64",
        installStrategy: "bun_single_file_executable",
        entrypoint: "bin/agentplane.exe",
      }),
    );
    expect(manifest.externalChannelSwitchGate).toEqual(
      expect.objectContaining({
        defaultInstallStrategy: "bun_single_file_executable",
        candidateInstallStrategy: "bun_single_file_executable",
        bunDefaultEligible: true,
      }),
    );
    expect(manifest.externalChannelSwitchGate.requiredEvidence).toContain(
      "bun_assets_pass_release_cycle_smoke",
    );
    for (const asset of manifest.platformAssets) {
      expect(manifest.releaseAssets.map((releaseAsset) => releaseAsset.name)).toContain(asset.name);
      expect(checksums).toContain(asset.name);
      expect(existsSync(path.join(outDir, asset.name))).toBe(true);
    }
    for (const asset of manifest.bunAssets) {
      expect(manifest.releaseAssets.map((releaseAsset) => releaseAsset.name)).toContain(asset.name);
      expect(checksums).toContain(asset.name);
      expect(existsSync(path.join(outDir, asset.name))).toBe(true);
    }
    expect(installSh).toContain("SHA256SUMS");
    expect(installSh).toContain('CHANNEL="${AGENTPLANE_INSTALL_CHANNEL:-bun}"');
    expect(installSh).not.toContain('asset="agentplane-v$VERSION-$platform-$arch.tar.gz"');
    expect(installSh).toContain('asset="agentplane-bun-v$VERSION-$platform-$arch.tar.gz"');
    expect(installSh).toContain('"$INSTALL_DIR/bin/agentplane" --version');
    expect(installSh).not.toContain("npm install");
    expect(installSh).not.toContain("need node");
    expect(installPs1).toContain("SHA256SUMS");
    expect(installPs1).toContain("$Channel = if ($env:AGENTPLANE_INSTALL_CHANNEL)");
    expect(installPs1).not.toContain('"agentplane-v$Version-win32-x64.zip"');
    expect(installPs1).toContain('"agentplane-bun-v$Version-win32-x64.zip"');
    expect(installPs1).toContain(String.raw`-split '\s+'`);
    expect(installPs1).not.toContain(String.raw`"bin\agentplane.cmd"`);
    expect(installPs1).toContain(String.raw`"bin\agentplane.exe"`);
    expect(installPs1).toContain("Join-Path $InstallDir $AgentplaneBin");
    expect(installPs1).not.toContain("npm install");
    expect(installPs1).not.toContain('Require-Command "node"');
  }, 90_000);

  it("packs a sanitized copy and checks the public bytes even on retry", async () => {
    const root = await makeTempRoot();
    const cli = path.join(root, "packages/agentplane");
    const out = path.join(root, "distribution");
    const build = path.join(cli, "dist/.build-manifest.json");
    await mkdir(path.dirname(build), { recursive: true });
    await mkdir(path.join(cli, "assets"));
    await writeFile(path.join(cli, "assets/file"), "fixture");
    await writeFile(
      path.join(cli, "package.json"),
      JSON.stringify({
        name: "agentplane",
        version: "1.2.3",
        files: ["dist/.build-manifest.json", "assets"],
        scripts: { prepack: "exit 1" },
      }),
    );
    const development = JSON.stringify({
      manifest_kind: "development",
      git_head: "abc123",
      watched_runtime_snapshot_hash: "snapshot",
      timestamp: 123,
    });
    await writeFile(build, development);
    const generate = () =>
      execFileAsync(
        "node",
        [SCRIPT_PATH, "--out", out, "--sha", "abc123", "--standalone-check-mode"],
        { cwd: root },
      );
    await generate();
    const tarball = path.join(out, ".npm-pack/agentplane-1.2.3.tgz");
    const bytes = await readFile(tarball);
    const { stdout } = await execFileAsync("tar", [
      "-xOzf",
      tarball,
      "package/dist/.build-manifest.json",
    ]);
    expect(JSON.parse(stdout)).toEqual({
      schema_version: 1,
      manifest_kind: "package",
      git_head: "abc123",
      watched_runtime_snapshot_hash: "snapshot",
      package_name: "agentplane",
      package_version: "1.2.3",
    });
    expect(await readFile(build, "utf8")).toBe(development);
    await writeFile(build, development.replace("123}", "456}"));
    await generate();
    const repeated = await readFile(tarball);
    expect(repeated.equals(bytes)).toBe(true);
    const manifestPath = path.join(out, "release-distribution.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      packages: { agentplane: { npmTarballSha256: string; npmTarballUrl: string } };
    };
    expect(manifest.packages.agentplane.npmTarballSha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    const mock = path.join(root, "registry.mjs");
    await writeFile(
      mock,
      `import {readFileSync} from "node:fs";
let calls = 0;
let elapsed = 0;
const scenario = process.env.REGISTRY_CASE;
const expected = {
  retry: [2, 5000],
  gap: [30, 145000],
  deadline: [120, 600000],
  late: [120, 600001],
  "invalid-url": [0, 0],
}[scenario] ?? [1, 0];
process.on("exit", () => {
  if (calls !== expected[0] || elapsed !== expected[1]) process.exitCode = 42;
});
// Metadata appeared at +368s. The archive became visible at +512s.
Object.defineProperty(performance, "now", { value: () => 368000 + elapsed });
globalThis.setTimeout = (resolve, ms) => {elapsed += ms; resolve();};
AbortSignal.timeout = (ms) => {
  if (ms !== Math.min(30000, 600000 - elapsed)) throw Error("wrong request timeout");
  return new AbortController().signal;
};
globalThis.fetch = async (url, opts) => {
  if (++calls > expected[0]) throw Error("unexpected retry");
  if (url !== "https://registry.npmjs.org/agentplane/-/agentplane-1.2.3.tgz" || opts.redirect !== "error") throw Error("wrong request");
  if (!(opts.signal instanceof AbortSignal)) throw Error("missing request timeout");
  if (scenario === "deadline" || (scenario === "retry" && calls === 1) ||
      (scenario === "gap" && performance.now() < 512000) ||
      (scenario === "late" && calls < 120)) return new Response(null,{status:404});
  if (scenario === "late") elapsed += 5001;
  if (scenario === "redirect") throw Error("redirect rejected");
  if (scenario === "denied") return new Response(null,{status:403});
  return new Response(readFileSync(${JSON.stringify(tarball)}));
};`,
    );
    const verify = (scenario = "success") =>
      execFileAsync("node", ["--import", mock, SCRIPT_PATH, "--out", out, "--verify-published"], {
        cwd: root,
        env: { ...process.env, REGISTRY_CASE: scenario },
      });
    await verify();
    await verify("retry");
    await verify("gap");
    for (const scenario of ["deadline", "late"]) {
      const expired = verify(scenario);
      await expect(expired).rejects.toThrow(/deadline exceeded/u);
      await expect(expired).rejects.toHaveProperty("code", 1);
    }
    await expect(verify("redirect")).rejects.toThrow(/redirect rejected/u);
    await expect(verify("denied")).rejects.toThrow(/HTTP 403/u);
    await writeFile(tarball, "changed");
    await expect(verify()).rejects.toThrow(/checksum mismatch/u);
    manifest.packages.agentplane.npmTarballUrl = "https://example.invalid/cli.tgz";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const invalid = verify("invalid-url");
    await expect(invalid).rejects.toThrow(/Unexpected npm tarball identity/u);
    await expect(invalid).rejects.toHaveProperty("code", 1);
  }, 30_000);

  it("uses the executing packaging runtime with a historical checkout that has no generator", async () => {
    const root = await makeTempRoot();
    const packageDir = path.join(root, "packages/agentplane");
    await mkdir(path.join(packageDir, "assets"), { recursive: true });
    await writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "agentplane", version: "1.2.3" }),
    );
    await writeFile(path.join(packageDir, "assets/fixture.txt"), "historical payload");
    const outDir = path.join(root, "distribution");
    await execFileAsync(
      "node",
      [SCRIPT_PATH, "--out", outDir, "--sha", "abc123", "--standalone-check-mode"],
      { cwd: root },
    );
    const manifest = JSON.parse(
      await readFile(path.join(outDir, "release-distribution.json"), "utf8"),
    ) as { sha: string; version: string; bunAssets: unknown[] };
    expect(manifest.sha).toBe("abc123");
    expect(manifest.version).toBe("1.2.3");
    expect(manifest.bunAssets).toHaveLength(5);
    expect(existsSync(path.join(root, "scripts"))).toBe(false);
    const { stdout } = await execFileAsync("tar", [
      "-xOzf",
      path.join(outDir, "agentplane-upgrade.tar.gz"),
      "./fixture.txt",
    ]);
    expect(stdout).toBe("historical payload");
  });

  it("validates standalone assets during release distribution check", async () => {
    const { stdout } = await execFileAsync("node", [SCRIPT_PATH, "--check"], {
      cwd: process.cwd(),
    });

    expect(stdout).toContain("release distribution check");
  }, 90_000);
});
