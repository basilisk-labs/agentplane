import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanGitEnv, configureGitUser, tempRepo } from "@agentplane/testkit";
import { makeTaskFixture } from "@agentplane/testkit/task";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import type { AgentWorkOrderV2 } from "@agentplaneorg/core/schemas";
import { verifyRetainedBaseline } from "./kernel-repository-baseline.js";
import type * as Preparation from "./direct-task-supervisor-implementation.js";
import { loadCommandContext } from "../shared/task-backend.js";

const mocks = vi.hoisted(() => ({ commit: vi.fn(), prepare: vi.fn() }));
vi.mock("../guard/impl/commit.js", () => ({ cmdCommit: mocks.commit }));
vi.mock("../shared/hook-shim-template.js", () => ({ assertHookRunnerReady: vi.fn() }));
vi.mock("./direct-task-supervisor-implementation.js", async (original) => ({
  ...(await original<typeof Preparation>()),
  prepareDirectImplementationEvidence: mocks.prepare,
}));
import {
  assertNoSavedStagingConflict,
  captureKernelRepositoryBaseline,
  commitCanonicalImplementation,
} from "./kernel-repository-coordinator.js";

const repositories: Awaited<ReturnType<typeof tempRepo>>[] = [];
beforeEach(() => vi.resetAllMocks());
afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repo) => repo.cleanup()));
});

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root,
    env: cleanGitEnv(),
    encoding: "utf8",
  }).trim();
}

async function repositoryFixture(mode: "direct" | "branch_pr" = "direct") {
  const repo = await tempRepo({ withDefaultConfig: true, branch: "main" });
  repositories.push(repo);
  await configureGitUser(repo.root);
  const command = await loadCommandContext({ cwd: repo.root });
  const id = "202611030000-RCV001";
  await command.taskBackend.writeTask(
    makeTaskFixture({
      id,
      task_kind: "docs",
      mutation_scope: "docs",
      execution_route: {
        schema_version: 1,
        requested_mode: mode,
        selected_mode: mode,
        repository_mode: mode,
        reason_codes: [`fixture_${mode}`],
        frozen: true,
      },
    }),
  );
  await mkdir(path.join(repo.root, "docs"));
  await writeFile(path.join(repo.root, "docs/spec.md"), "Original specification\n");
  git(repo.root, "add", "--all");
  git(repo.root, "commit", "-m", "fixture original direct repository");
  if (mode === "branch_pr") git(repo.root, "checkout", "-q", "-b", `task/${id}/fixture`);
  const order = {
    task: { id, work_item_id: "documentation", revision: 1 },
    work_order_id: k.kernelDigest("documentation work order"),
    authority: { writable_roots: [path.join(repo.root, "docs/spec.md")] },
  } as AgentWorkOrderV2;
  return { repo, command, order };
}

it.each([
  ["delete", ".", "docs/spec.md"],
  ["delete", "docs", "docs/spec.md"],
  ["rename", "docs/other.md", "docs/spec.md"],
  ["rename", "docs/spec.md", "docs/other.md"],
])("checks staged %s against exact baseline ownership (%s)", async (operation, scope, foreign) => {
  const { repo, command, order } = await repositoryFixture();
  const scoped = {
    ...order,
    authority: { ...order.authority, writable_roots: [path.join(repo.root, scope)] },
  };
  if (operation === "delete") git(repo.root, "rm", "docs/spec.md");
  else git(repo.root, "mv", "docs/spec.md", "docs/other.md");
  const index = git(repo.root, "write-tree");
  command.git.invalidateStatus();
  expect(await command.git.statusStagedPaths()).toContain(foreign);
  await expect(captureKernelRepositoryBaseline(command, scoped)).rejects.toMatchObject({
    code: "E_VALIDATION",
    context: {
      reason_code: "canonical_unrelated_staging",
      staged_paths:
        operation === "rename" && scope === "docs/spec.md" ? [foreign, scope] : [foreign],
    },
  });
  expect(git(repo.root, "write-tree")).toBe(index);
  git(repo.root, "restore", "--staged", "--", "docs");
  await expect(captureKernelRepositoryBaseline(command, scoped)).resolves.toMatchObject({
    work_order_id: order.work_order_id,
  });
});

it("accepts an exact staged deletion without changing the index", async () => {
  const { repo, command, order } = await repositoryFixture();
  git(repo.root, "rm", "docs/spec.md");
  const index = git(repo.root, "write-tree");
  const baseline = await captureKernelRepositoryBaseline(command, order);
  expect(baseline.status.lines).toContain("D  docs/spec.md");
  expect(git(repo.root, "write-tree")).toBe(index);
});

it.each([
  "result.json",
  "received-result.json",
  "command-input.json",
  "accepted-result.json",
  "repository-commit-intent.json",
  "repository-followup-commit-intent.json",
  "repository-evidence.json",
])("requires the original implementation baseline after %s", async (file) => {
  const { repo, command, order } = await repositoryFixture();
  const current = await captureKernelRepositoryBaseline(command, order);
  const directory = path.join(repo.root, ".git/recovery-exchange");
  await mkdir(directory);
  await writeFile(path.join(directory, "work-order.json"), JSON.stringify(order));
  const verify = () => verifyRetainedBaseline(command, directory, current);
  expect(await verify()).toBe(false);
  await writeFile(path.join(directory, file), "{}");
  await expect(verify()).rejects.toMatchObject({
    code: "E_VALIDATION",
    context: {
      reason_code: "canonical_repository_baseline_missing",
      work_order_id: order.work_order_id,
    },
  });
  expect(await readdir(directory)).not.toContain("repository-baseline.json");
  expect(await readFile(path.join(directory, file), "utf8")).toBe("{}");
  expect(mocks.commit).not.toHaveBeenCalled();
});

it.each(["add", "modify", "delete"])(
  "diagnoses a saved direct baseline after unstaging (%s)",
  async (change) => {
    const { repo, command, order } = await repositoryFixture();
    const file = "docs/spec.md";
    if (change === "delete") git(repo.root, "rm", file);
    else {
      if (change === "add") {
        git(repo.root, "rm", file);
        git(repo.root, "commit", "-m", "fixture without spec");
        await mkdir(path.join(repo.root, "docs"), { recursive: true });
      }
      await writeFile(path.join(repo.root, file), "Updated\n");
      git(repo.root, "add", file);
    }
    const saved = await captureKernelRepositoryBaseline(command, order);
    const directory = path.join(repo.root, ".git/recovery-exchange");
    await mkdir(directory);
    const target = path.join(directory, "repository-baseline.json");
    const original = JSON.stringify(saved);
    await writeFile(target, original);
    git(repo.root, "restore", "--staged", file);
    const current = await captureKernelRepositoryBaseline(command, order);
    const context = {
      reason_code: "canonical_saved_baseline_conflict",
      task_id: order.task.id,
      work_order_id: order.work_order_id,
      conflicting_paths: [file],
      diagnostic_next_action_command: "git status --short --untracked-files=all",
    };
    await expect(
      commitCanonicalImplementation({
        command,
        directory,
        work_order: order,
        changed_paths: [file],
      }),
    ).rejects.toMatchObject({ code: "E_VALIDATION", context: { ...context, phase: "result" } });
    await expect(
      assertNoSavedStagingConflict(command, saved, current, "reissue"),
    ).rejects.toMatchObject({ code: "E_VALIDATION", context: { ...context, phase: "reissue" } });
    for (const other of [
      { ...saved, tree: "wrong" },
      { ...saved, task_revision: 99 },
      { ...saved, status: { ...saved.status, lines: [...saved.status.lines, "malformed"] } },
      current,
    ]) {
      await expect(
        assertNoSavedStagingConflict(command, other, current, "reissue"),
      ).resolves.toBeUndefined();
    }
    expect(await readFile(target, "utf8")).toBe(original);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(git(repo.root, "rev-parse", "HEAD")).toBe(saved.head);
  },
);

it.each([false, true])(
  "rejects index drift during direct baseline capture (restaged %s)",
  async (restaged) => {
    const { repo, command, order } = await repositoryFixture();
    git(repo.root, "rm", "docs/spec.md");
    const read = command.git.statusStagedPaths.bind(command.git);
    vi.spyOn(command.git, "statusStagedPaths").mockImplementationOnce(async () => {
      git(repo.root, "restore", "--staged", "--", "docs/spec.md");
      const paths = await read();
      if (restaged) git(repo.root, "add", "-u");
      return paths;
    });
    await expect(captureKernelRepositoryBaseline(command, order)).rejects.toMatchObject({
      code: "E_VALIDATION",
      context: { reason_code: "canonical_baseline_changed" },
    });
  },
);

it.each([
  "absent",
  "none",
  "empty",
  "outside",
  "mixed",
  "traversal",
  "alias",
  "branch_pr",
  "mixed-delta",
])("does not grant checkout evidence to %s roots", async (scenario) => {
  const { repo, command, order } = await repositoryFixture(
    scenario === "branch_pr" ? "branch_pr" : "direct",
  );
  const baseline = await captureKernelRepositoryBaseline(command, order);
  const directory = path.join(repo.root, ".git/recovery-exchange");
  await mkdir(directory);
  await writeFile(path.join(directory, "repository-baseline.json"), JSON.stringify(baseline));
  const invalid: Record<string, string[]> = {
    "mixed-delta": [path.join(repo.root, "docs")],
    branch_pr: [repo.root],
    none: [],
    empty: [""],
    outside: [path.resolve(repo.root, "../other")],
    mixed: [path.join(repo.root, "docs2"), path.join(repo.root, "src")],
    traversal: [repo.root + "/docs/.."],
    alias: [repo.root + "/."],
  };
  const work_order = {
    ...order,
    authority: { ...order.authority, writable_roots: invalid[scenario] ?? [] },
  };
  if (scenario === "absent") Reflect.deleteProperty(work_order.authority, "writable_roots");
  await writeFile(path.join(repo.root, "docs/spec.md"), "Updated\n");
  const actual = await vi.importActual<typeof Preparation>(
    "./direct-task-supervisor-implementation.js",
  );
  mocks.prepare.mockImplementation(actual.prepareDirectImplementationEvidence);
  mocks.commit.mockImplementation(() => {
    git(repo.root, "commit", "-m", "🚧 RCV001 task: apply canonical agent result");
    return Promise.resolve(0);
  });
  const attempt = commitCanonicalImplementation({
    command,
    directory,
    work_order,
    changed_paths:
      scenario === "mixed-delta" ? ["docs/spec.md", "src/outside.ts"] : ["docs/spec.md"],
  });
  if (scenario === "traversal" || scenario === "alias" || scenario === "branch_pr") {
    await expect(attempt).rejects.toThrow("outside its approved scope");
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        allowed_paths: ["", `${command.config.paths.workflow_dir}/${order.task.id}`],
      }),
    );
  } else {
    await expect(attempt).rejects.toThrow();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(git(repo.root, "rev-parse", "HEAD")).toBe(baseline.head);
  }
});

it.each(["retry", "missing-intent", "changed-commit", "checkout"])(
  "reconciles a real direct documentation commit after evidence freeze fails (%s)",
  async (scenario) => {
    const { repo, command, order } = await repositoryFixture();
    if (scenario === "checkout") order.authority.writable_roots = [repo.root];
    const baseline = await captureKernelRepositoryBaseline(command, order);
    const directory = path.join(repo.root, ".git/recovery-exchange");
    await mkdir(directory);
    await writeFile(path.join(directory, "repository-baseline.json"), JSON.stringify(baseline));
    await writeFile(path.join(repo.root, "docs/spec.md"), "Completed specification\n");
    mocks.commit.mockImplementation(() => {
      git(repo.root, "commit", "-m", "🚧 RCV001 task: apply canonical agent result");
      return Promise.resolve(0);
    });
    const actual = await vi.importActual<typeof Preparation>(
      "./direct-task-supervisor-implementation.js",
    );
    mocks.prepare.mockImplementation(actual.prepareDirectImplementationEvidence);
    mocks.prepare.mockResolvedValueOnce({
      status: "missing",
      reason: "Injected independent evidence freeze failure",
    });
    const options = { command, directory, work_order: order, changed_paths: ["docs/spec.md"] };
    await expect(commitCanonicalImplementation(options)).rejects.toThrow(
      "Injected independent evidence freeze failure",
    );
    const implementation = git(repo.root, "rev-parse", "HEAD");
    expect(implementation).not.toBe(baseline.head);
    expect(mocks.commit).toHaveBeenCalledTimes(1);
    expect(mocks.commit).toHaveBeenCalledWith(expect.objectContaining({ allow: ["docs/spec.md"] }));
    const intentFile = path.join(directory, "repository-commit-intent.json");
    const intent = await readFile(intentFile, "utf8");
    if (scenario === "missing-intent") {
      const { rename } = await import("node:fs/promises");
      await rename(intentFile, `${intentFile}.retained`);
    }
    if (scenario === "changed-commit") {
      await writeFile(path.join(repo.root, "foreign.txt"), "Unrelated implementation\n");
      git(repo.root, "add", "foreign.txt");
      git(repo.root, "commit", "-m", "unrelated commit after the interrupted effect");
    }
    if (scenario !== "retry" && scenario !== "checkout") {
      await expect(commitCanonicalImplementation(options)).rejects.toThrow(
        scenario === "missing-intent"
          ? "changed Git history before commit dispatch"
          : "in doubt and cannot be reconciled",
      );
    } else {
      await expect(commitCanonicalImplementation(options)).resolves.toMatchObject({
        implementation_commit: implementation,
        evaluator_target: implementation,
        base_commit: baseline.head,
        changed_paths: ["docs/spec.md"],
      });
      expect(git(repo.root, "rev-parse", "HEAD")).toBe(implementation);
      expect(await readFile(intentFile, "utf8")).toBe(intent);
    }
    expect(mocks.commit).toHaveBeenCalledTimes(1);
    expect(git(repo.root, "rev-list", "--count", `${baseline.head}..${implementation}`)).toBe("1");
    expect(await readFile(path.join(repo.root, "docs/spec.md"), "utf8")).toBe(
      "Completed specification\n",
    );
  },
);

it.each([
  "add",
  "modify",
  "delete",
  "partial",
  "partial-add",
  "partial-mode",
  "recreated",
  "retry-content",
  "retry-mode",
  "retry",
])("protects a direct index entry before staging (%s)", async (scenario) => {
  const { repo, command, order } = await repositoryFixture();
  const file = scenario.endsWith("add") ? "docs/new.md" : "docs/spec.md";
  const target = path.join(repo.root, file);
  order.authority.writable_roots = [target];
  const retry = scenario.startsWith("retry");
  if (scenario === "delete" || scenario === "recreated") {
    git(repo.root, "rm", file);
    if (scenario === "recreated") {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "working\n");
    }
  } else if (!retry) {
    await writeFile(target, "staged\n");
    git(repo.root, "add", file);
    if (scenario.startsWith("partial")) await writeFile(target, "working\n");
    if (scenario === "partial-mode") {
      git(repo.root, "add", file);
      git(repo.root, "update-index", "--chmod=+x", file);
    }
  }
  const baseline = await captureKernelRepositoryBaseline(command, order);
  const directory = path.join(repo.root, ".git/recovery-exchange");
  await mkdir(directory);
  await writeFile(path.join(directory, "repository-baseline.json"), JSON.stringify(baseline));
  const attempt = () =>
    commitCanonicalImplementation({
      command,
      directory,
      work_order: order,
      changed_paths: [file],
    });
  mocks.commit.mockRejectedValue(new Error("fixture commit boundary"));
  if (retry) {
    await writeFile(target, "working\n");
    await expect(attempt()).rejects.toThrow("fixture commit boundary");
    if (scenario === "retry-content") {
      await writeFile(target, "foreign\n");
      git(repo.root, "add", file);
      await writeFile(target, "working\n");
    }
    if (scenario === "retry-mode") git(repo.root, "update-index", "--chmod=+x", file);
  }
  const tree = git(repo.root, "write-tree");
  if (scenario.startsWith("partial") || scenario === "recreated" || scenario.startsWith("retry-")) {
    await expect(attempt()).rejects.toMatchObject({
      code: "E_VALIDATION",
      context: { reason_code: "canonical_partial_staging", staged_paths: [file] },
    });
    expect(await readFile(target, "utf8")).toBe("working\n");
    expect(mocks.commit).toHaveBeenCalledTimes(retry ? 1 : 0);
  } else {
    await expect(attempt()).rejects.toThrow("fixture commit boundary");
    expect(mocks.commit).toHaveBeenCalledTimes(retry ? 2 : 1);
  }
  expect(git(repo.root, "write-tree")).toBe(tree);
  expect(git(repo.root, "rev-parse", "HEAD")).toBe(baseline.head);
});
