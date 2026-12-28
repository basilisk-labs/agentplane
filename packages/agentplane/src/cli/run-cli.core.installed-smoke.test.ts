import { execFile } from "node:child_process";
import { cp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { compactPlanInput } from "../commands/task/create-plan-input.testkit.js";

import {
  cleanGitEnv,
  configureGitUser,
  installRunCliIntegrationHarness,
  mkGitRepoRootWithBranch,
  mkTempDir,
  pathExists,
} from "@agentplane/testkit";

installRunCliIntegrationHarness();

const execFileAsync = promisify(execFile);
const INSTALLED_SMOKE_TIMEOUT_MS = 300_000;

type CommandResult = {
  code: number;
  stderr: string;
  stdout: string;
};

function packageRoot(): string {
  return path.resolve(process.cwd(), "packages", "agentplane");
}

function installedEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...cleanGitEnv(),
    AGENTPLANE_DEV_ALLOW_STALE_DIST: "1",
    AGENTPLANE_NO_UPDATE_CHECK: "1",
    ...extra,
  };
}

async function copyIfExists(from: string, to: string): Promise<void> {
  if (await pathExists(from)) {
    await cp(from, to, { recursive: true });
  }
}

async function createPseudoInstalledAgentplane(): Promise<string> {
  const sourceRoot = packageRoot();
  const installRoot = await mkTempDir();
  await mkdir(path.join(installRoot, "bin"), { recursive: true });

  await copyIfExists(path.join(sourceRoot, "bin"), path.join(installRoot, "bin"));
  await copyIfExists(path.join(sourceRoot, "dist"), path.join(installRoot, "dist"));
  await copyIfExists(path.join(sourceRoot, "assets"), path.join(installRoot, "assets"));
  await copyIfExists(path.join(sourceRoot, "package.json"), path.join(installRoot, "package.json"));
  await copyIfExists(path.join(sourceRoot, "README.md"), path.join(installRoot, "README.md"));
  await copyIfExists(path.join(sourceRoot, "LICENSE"), path.join(installRoot, "LICENSE"));

  const nodeModules = path.join(sourceRoot, "node_modules");
  if (await pathExists(nodeModules)) {
    await symlink(nodeModules, path.join(installRoot, "node_modules"), "dir");
  }

  return realpath(path.join(installRoot, "bin", "agentplane.js"));
}

function apBinFromAgentplaneBin(binPath: string): string {
  return path.join(path.dirname(binPath), "ap.js");
}

function runInstalled(
  binPath: string,
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [binPath, ...args],
      {
        cwd: opts.cwd,
        env: installedEnv(opts.env),
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const maybeError = error as NodeJS.ErrnoException | null;
        resolve({
          code: typeof maybeError?.code === "number" ? maybeError.code : 0,
          stderr: String(stderr),
          stdout: String(stdout),
        });
      },
    );
  });
}

async function expectInstalledOk(
  binPath: string,
  args: readonly string[],
  cwd: string,
): Promise<CommandResult> {
  const result = await runInstalled(binPath, args, { cwd });
  expect(result, [args.join(" "), result.stdout, result.stderr].join("\n")).toMatchObject({
    code: 0,
  });
  return result;
}

async function createSeedRepo(): Promise<string> {
  const root = await mkGitRepoRootWithBranch("main");
  await configureGitUser(root);
  await writeFile(path.join(root, "README.md"), "# Installed smoke\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: root, env: cleanGitEnv() });
  await execFileAsync("git", ["commit", "-m", "seed"], { cwd: root, env: cleanGitEnv() });
  return root;
}

async function createTask(binPath: string, root: string, title: string): Promise<string> {
  const result = await expectInstalledOk(
    binPath,
    [
      "task",
      "create",
      title,
      "--description",
      "Installed runtime smoke task",
      "--priority",
      "med",
      "--owner",
      "CODER",
      "--tag",
      "code",
      "--task-kind",
      "code",
      "--mutation-scope",
      "code",
      "--scope-root",
      "README.md",
      "--resource",
      "installed-runtime-smoke",
      "--verify",
      "node --version",
      "--json",
      "--root",
      root,
    ],
    root,
  );
  return (JSON.parse(result.stdout) as { task_id: string }).task_id;
}

async function approveCanonicalPlan(binPath: string, root: string, taskId: string): Promise<void> {
  const plan = {
    work_items: [
      {
        id: "installed-runtime-smoke",
        depends_on: [],
        required_inputs: [],
        expected_outputs: ["installed-runtime-smoke"],
        execution_requirements: {
          scope_roots: ["README.md"],
          repository_effects: ["source_code"],
          external_effects: [],
          capabilities: ["repository_write"],
          resources: ["installed-runtime-smoke"],
        },
        optional: false,
        contract: {
          objective: "Run the installed AgentPlane runtime smoke scenario.",
          acceptance_criteria: ["The generated project remains usable."],
          verification_commands: ["node --version"],
          role: "EXECUTOR",
        },
      },
    ],
  };
  await expectInstalledOk(
    binPath,
    ["task", "plan", "set", taskId, "--text", JSON.stringify(plan), "--root", root],
    root,
  );
  await expectInstalledOk(
    binPath,
    ["task", "plan", "approve", taskId, "--by", "USER", "--root", root],
    root,
  );
}

async function createBranchTaskWithoutHooks() {
  const bin = await createPseudoInstalledAgentplane();
  const root = await createSeedRepo();
  await expectInstalledOk(
    bin,
    [
      "init",
      "--yes",
      "--workflow",
      "branch_pr",
      "--backend",
      "local",
      "--hooks",
      "false",
      "--require-plan-approval",
      "false",
    ],
    root,
  );
  const plan = compactPlanInput();
  plan.work_items[0]!.scope_roots = ["result.txt"];
  const planFile = path.join(await mkTempDir(), "plan.json");
  await writeFile(planFile, JSON.stringify(plan));
  const created = await expectInstalledOk(
    bin,
    [
      "task",
      "create",
      "Produce a report",
      "--description",
      "Write the requested report",
      "--task-kind",
      "code",
      "--mutation-scope",
      "code",
      "--scope-root",
      "result.txt",
      "--repository-effect",
      "source_code",
      "--verify",
      "node --version",
      "--plan-file",
      planFile,
      "--json",
    ],
    root,
  );
  const { task_id: taskId } = JSON.parse(created.stdout) as { task_id: string };
  return { bin, root, taskId };
}

describe("installed AgentPlane smoke", { timeout: INSTALLED_SMOKE_TIMEOUT_MS }, () => {
  it("exposes the experimental ap agent-mode entrypoint", async () => {
    const binPath = await createPseudoInstalledAgentplane();
    const apBin = apBinFromAgentplaneBin(binPath);

    const version = await expectInstalledOk(apBin, ["--version"], process.cwd());
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

    const help = await expectInstalledOk(apBin, ["help"], process.cwd());
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).not.toContain("Examples:");

    const nextHelp = await expectInstalledOk(apBin, ["next", "--help"], process.cwd());
    expect(nextHelp.stdout).toContain("agentplane task next [options]");
    expect(nextHelp.stdout).not.toContain("Examples:");
  });

  it("initializes a clean direct project and leaves managed pre-push hooks usable", async () => {
    const binPath = await createPseudoInstalledAgentplane();
    const root = await createSeedRepo();
    const remote = path.join(await mkTempDir(), "origin.git");
    await execFileAsync("git", ["init", "--bare", remote], { env: cleanGitEnv() });
    await execFileAsync("git", ["remote", "add", "origin", remote], {
      cwd: root,
      env: cleanGitEnv(),
    });
    await expectInstalledOk(
      binPath,
      [
        "init",
        "--yes",
        "--workflow",
        "direct",
        "--backend",
        "local",
        "--hooks",
        "true",
        "--require-network-approval",
        "true",
        "--root",
        root,
      ],
      root,
    );

    const shim = await readFile(path.join(root, ".agentplane", "bin", "agentplane"), "utf8");
    expect(shim).toContain("agentplane-hook-shim");
    expect(shim).toContain(`INSTALL_BIN='${binPath}'`);

    await expect(
      execFileAsync("git", ["push", "-u", "origin", "main"], {
        cwd: root,
        env: installedEnv(),
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toBeDefined();

    const taskId = await createTask(binPath, root, "Installed direct smoke");
    await approveCanonicalPlan(binPath, root, taskId);
    const packet = await expectInstalledOk(
      binPath,
      ["task", "advance", taskId, "--agent-json", "--root", root],
      root,
    );
    expect(JSON.parse(packet.stdout)).toMatchObject({
      task_id: taskId,
      action: { kind: "agent_episode" },
      authority: { role: "EXECUTOR" },
    });
  });

  it.each(["common", "absolute", "relative", "different", "external"] as const)(
    "materializes a missing shim only for managed effective worktree hooks (%s)",
    async (mode) => {
      const { bin, root, taskId } = await createBranchTaskWithoutHooks();
      const git = async (...args: string[]) =>
        execFileAsync("git", args, { cwd: root, env: cleanGitEnv() });
      const shim = ".agentplane/bin/agentplane";
      const tracked = await git("ls-tree", "HEAD", shim);
      expect(tracked.stdout).toBe("");
      const hooks = path.join(root, ".githooks");
      if (mode !== "common") {
        await git("config", "core.hooksPath", mode === "relative" ? ".githooks" : hooks);
      }
      await expectInstalledOk(bin, ["hooks", "install"], root);
      if (mode === "different" || mode === "external") {
        const other = await mkTempDir();
        await writeFile(path.join(other, "pre-push"), "# agentplane-hook\n");
        if (mode === "different") {
          const config = path.join(other, "linked.cfg");
          await git("config", "--file", config, "core.hooksPath", other);
          await git("config", "includeIf.gitdir:**/.git/worktrees/**.path", config);
        } else {
          await git("config", "core.hooksPath", other);
        }
      }
      await expectInstalledOk(
        bin,
        ["work", "start", taskId, "--agent", "CODER", "--slug", "hooks", "--worktree"],
        root,
      );
      const target = path.join(root, ".agentplane", "worktrees", `${taskId}-hooks`);
      const effective = await git("-C", target, "rev-parse", "--git-path", "hooks");
      const source = await git("rev-parse", "--git-path", "hooks");
      const needsShim = mode === "absolute" || mode === "common";
      expect(
        path.resolve(target, effective.stdout.trim()) === path.resolve(root, source.stdout.trim()),
      ).toBe(needsShim || mode === "external");
      expect(await pathExists(path.join(target, shim))).toBe(needsShim);
      if (needsShim) {
        expect(await readFile(path.join(target, shim), "utf8")).toContain(`INSTALL_BIN='${bin}'`);
      }
    },
  );

  it("advances and reenters a branch_pr worktree without installing disabled hooks", async () => {
    const { bin, root, taskId } = await createBranchTaskWithoutHooks();
    const advance = ["task", "advance", taskId, "--agent-json"];
    const initial = await expectInstalledOk(bin, advance, root);
    const { action } = JSON.parse(initial.stdout) as {
      action: { kind: string; must_run_from: string };
    };
    expect(action.kind).toBe("external_wait");
    const target = action.must_run_from;
    expect(await pathExists(path.join(target, ".agentplane/bin/agentplane"))).toBe(false);
    expect(await pathExists(path.join(target, ".agentplane/tasks", taskId, "README.md"))).toBe(
      true,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const packet = await expectInstalledOk(bin, advance, target);
      expect(JSON.parse(packet.stdout)).toMatchObject({
        task_id: taskId,
        action: { kind: "agent_episode" },
        authority: { role: "EXECUTOR" },
      });
    }
  });

  it("initializes a branch_pr project and seeds worktree hook shims from the installed binary", async () => {
    const binPath = await createPseudoInstalledAgentplane();
    const root = await createSeedRepo();

    await expectInstalledOk(
      binPath,
      [
        "init",
        "--yes",
        "--workflow",
        "branch_pr",
        "--backend",
        "local",
        "--hooks",
        "true",
        "--require-network-approval",
        "true",
        "--root",
        root,
      ],
      root,
    );
    await expectInstalledOk(binPath, ["branch", "base", "set", "main", "--root", root], root);

    const taskId = await createTask(binPath, root, "Installed branch_pr smoke");
    await approveCanonicalPlan(binPath, root, taskId);
    await expectInstalledOk(
      binPath,
      [
        "work",
        "start",
        taskId,
        "--agent",
        "CODER",
        "--slug",
        "installed-smoke",
        "--worktree",
        "--root",
        root,
      ],
      root,
    );

    const worktreeRoot = path.join(root, ".agentplane", "worktrees", `${taskId}-installed-smoke`);
    const shim = await readFile(
      path.join(worktreeRoot, ".agentplane", "bin", "agentplane"),
      "utf8",
    );
    expect(shim).toContain("agentplane-hook-shim");
    expect(shim).toContain(`INSTALL_BIN='${binPath}'`);
    expect(shim).toContain("AGENTPLANE_HOOK_ALLOW_GLOBAL");
  });
});
