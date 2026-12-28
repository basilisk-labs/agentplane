import { readdir } from "node:fs/promises";
import path from "node:path";
import { gitEnv, parseTaskIdFromBranch } from "@agentplaneorg/core/git";
import { runProcess } from "@agentplaneorg/core/process";
import type { AgentWorkOrderV2 } from "@agentplaneorg/core/schemas";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import { CliError } from "../../shared/errors.js";
import { isRecord } from "../../shared/guards.js";
import { readStableRegularTextNoFollow } from "../../shared/stable-file.js";
import { withDiagnosticContext } from "../shared/diagnostics.js";
import { loadTaskFromContext, type CommandContext } from "../shared/task-backend.js";
import {
  readDirectRepositoryStatus,
  readDirectTaskHead,
  type DirectRepositoryStatus,
} from "./direct-task-finalization.js";
import { pathFromStatusLine, pathsFromStatusLine } from "./git-status-path.js";
import type { KernelRepositoryBaseline } from "./kernel-repository-types.js";

export async function gitValue(
  command: CommandContext,
  args: string[],
  label: string,
  empty = false,
) {
  const result = await runProcess({
    command: "git",
    args,
    cwd: command.resolvedProject.gitRoot,
    reject: false,
  });
  const value = result.stdout.trim();
  if (result.exitCode !== 0 || (!empty && !value))
    throw new Error(`Canonical ${label} is unavailable`);
  return value;
}

export function taskArtifactPath(
  command: CommandContext,
  taskId: string,
  candidate: string,
): boolean {
  const prefix = `${command.config.paths.workflow_dir}/${taskId}/`;
  return candidate === prefix.slice(0, -1) || candidate.startsWith(prefix);
}

export function nonTaskStatusLines(
  command: CommandContext,
  taskId: string,
  status: DirectRepositoryStatus,
): string[] {
  return status.lines.filter((line) => {
    const candidate = pathFromStatusLine(line);
    return !candidate || !taskArtifactPath(command, taskId, candidate);
  });
}

export async function assertDirectRestage(
  command: CommandContext,
  taskId: string,
  paths: readonly string[],
) {
  // A path-only intent cannot prove ownership of staged bytes after a hook refusal.
  // The caller excludes absent staged deletions. A remaining D may hide a recreated file.
  const { stdout } = await runProcess({
    command: "git",
    args: [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=no",
      "--",
      ...paths,
    ],
    cwd: command.resolvedProject.gitRoot,
    env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: "0" },
  });
  const conflicts = stdout
    .split("\0")
    .filter((entry) => /^(?:D|[^ ][^ ])/u.test(entry))
    .map((entry) => entry.slice(3));
  if (conflicts.length === 0) return;
  const task = await loadTaskFromContext({ ctx: command, taskId });
  if (task.execution_route?.repository_mode !== "direct") return;
  throw new CliError({
    code: "E_VALIDATION",
    message:
      "Direct commit would overwrite partial staging. Preserve the index and inspect the staged and working changes before retrying.",
    context: {
      reason_code: "canonical_partial_staging",
      task_id: taskId,
      staged_paths: conflicts,
    },
  });
}

async function assertCanonicalCheckout(
  command: CommandContext,
  order: AgentWorkOrderV2,
  branch: string,
  head: string,
  status: DirectRepositoryStatus,
): Promise<void> {
  const taskId = order.task.id;
  const task = await loadTaskFromContext({ ctx: command, taskId });
  if (task.execution_route?.repository_mode === "direct") {
    const root = command.resolvedProject.gitRoot;
    // The NUL-delimited adapter includes both sides of a rename. Bracket it with
    // the same status observation used by the immutable exchange baseline.
    command.git.invalidateStatus();
    const staged = new Set(
      status.lines
        .filter((line) => !line.startsWith(" ") && !line.startsWith("?"))
        .flatMap(pathsFromStatusLine),
    );
    const observed = await command.git.statusStagedPaths();
    const [currentHead, currentBranch, currentStatus] = await Promise.all([
      readDirectTaskHead(root),
      gitValue(command, ["branch", "--show-current"], "branch"),
      readDirectRepositoryStatus(root),
    ]);
    if (
      staged.size !== observed.length ||
      observed.some((file) => !staged.has(file)) ||
      head !== currentHead ||
      branch !== currentBranch ||
      !currentStatus ||
      k.kernelDigest(status) !== k.kernelDigest(currentStatus)
    )
      throw new CliError({
        code: "E_VALIDATION",
        message: `Repository changed during direct baseline capture. Inspect the checkout before retrying task advance for ${taskId}.`,
        context: { reason_code: "canonical_baseline_changed", task_id: taskId },
      });
    // Commit preparation adopts only exact baseline paths, not directory descendants.
    const roots = new Set(
      order.authority.writable_roots.map((file) =>
        path.relative(root, file).split(path.sep).join("/"),
      ),
    );
    const baselinePaths = new Set(
      nonTaskStatusLines(command, taskId, status).map(pathFromStatusLine),
    );
    const unrelated = observed.filter(
      (file) =>
        !taskArtifactPath(command, taskId, file) && (!roots.has(file) || !baselinePaths.has(file)),
    );
    if (unrelated.length > 0)
      throw new CliError({
        code: "E_VALIDATION",
        message: `Staged paths outside direct baseline ownership: ${unrelated.join(", ")}. Separate these changes before retrying task advance for ${taskId}.`,
        context: {
          reason_code: "canonical_unrelated_staging",
          task_id: taskId,
          staged_paths: unrelated,
        },
      });
    return;
  }
  if (task.execution_route?.repository_mode !== "branch_pr") return;
  if (parseTaskIdFromBranch(command.config.branch.task_prefix, branch) !== taskId) {
    throw new Error(
      `Canonical branch_pr implementation requires the dedicated task worktree; observed ${branch}.`,
    );
  }
}

export async function captureKernelRepositoryBaseline(
  command: CommandContext,
  order: AgentWorkOrderV2,
): Promise<KernelRepositoryBaseline> {
  const [head, branch, tree, status] = await Promise.all([
    readDirectTaskHead(command.resolvedProject.gitRoot),
    gitValue(command, ["branch", "--show-current"], "branch"),
    gitValue(command, ["rev-parse", "HEAD^{tree}"], "tree"),
    readDirectRepositoryStatus(command.resolvedProject.gitRoot),
  ]);
  if (!head || !status) throw new Error("Canonical repository baseline is unavailable");
  await assertCanonicalCheckout(command, order, branch, head, status);
  return repositoryBaseline(command, order, { branch, head, tree, status });
}

export function repositoryBaseline(
  command: CommandContext,
  order: AgentWorkOrderV2,
  snapshot: Pick<KernelRepositoryBaseline, "branch" | "head" | "tree" | "status">,
): KernelRepositoryBaseline {
  return {
    schema_version: 1,
    kind: "canonical_repository_baseline",
    task_id: order.task.id,
    work_item_id: order.task.work_item_id!,
    task_revision: order.task.revision ?? 0,
    work_order_id: order.work_order_id,
    checkout: command.resolvedProject.gitRoot,
    ...snapshot,
  };
}

export async function readKernelRepositoryBaseline(
  directory: string,
): Promise<KernelRepositoryBaseline> {
  return JSON.parse(
    await readStableRegularTextNoFollow(
      path.join(directory, "repository-baseline.json"),
      "canonical repository baseline",
    ),
  ) as KernelRepositoryBaseline;
}

// A status transition proves a baseline conflict, not unchanged file contents or a safe replay.
export async function assertNoSavedStagingConflict(
  command: CommandContext,
  saved: unknown,
  current: KernelRepositoryBaseline,
  phase: "result" | "reissue",
): Promise<void> {
  if (!isRecord(saved) || !isRecord(saved.status)) return;
  const status = saved.status;
  if (
    status.command !== current.status.command ||
    !Array.isArray(status.lines) ||
    !status.lines.every(
      (line): line is string =>
        typeof line === "string" && /^(?:\?\?|[MADRCUT][ MADRCUT]| [MDATU]) .+/u.test(line),
    ) ||
    new Set(status.lines).size !== status.lines.length ||
    k.kernelDigest(saved) !==
      k.kernelDigest({
        ...current,
        status: { command: current.status.command, lines: status.lines },
      })
  )
    return;
  const lines = new Set(current.status.lines);
  const conflicts = nonTaskStatusLines(command, current.task_id, {
    command: current.status.command,
    lines: status.lines,
  })
    .filter(
      (line) =>
        !lines.has(line) &&
        /^[AMD] {2}/u.test(line) &&
        lines.has((line.startsWith("A") ? "??" : " " + line[0]) + line.slice(2)),
    )
    .map(pathFromStatusLine);
  if (conflicts.length === 0) return;
  const task = await loadTaskFromContext({ ctx: command, taskId: current.task_id });
  if (task.execution_route?.repository_mode !== "direct") return;
  throw new CliError({
    code: "E_VALIDATION",
    message: `Saved repository baseline conflicts with current staging for ${current.task_id}: ${conflicts.join(", ")}.`,
    context: withDiagnosticContext(
      {
        reason_code: "canonical_saved_baseline_conflict",
        phase,
        task_id: current.task_id,
        work_order_id: current.work_order_id,
        authoritative_checkout: current.checkout,
        conflicting_paths: conflicts,
      },
      {
        state: "The original WorkOrder baseline is immutable.",
        likelyCause: "A previously staged path now has a different index status.",
        hint:
          phase === "result"
            ? "Preserve the exchange and working files. Do not resubmit this answer. Follow the latest task advance packet or stop for operator review."
            : "Preserve the exchange and working files. Stop for operator review before any further changes.",
        nextAction: {
          command: "git status --short --untracked-files=all",
          reason: "inspect index and working tree without changing staged paths",
        },
      },
    ),
  });
}

export async function verifyRetainedBaseline(
  command: CommandContext,
  directory: string,
  current: KernelRepositoryBaseline,
): Promise<boolean> {
  const files = new Set(await readdir(directory));
  if (!files.has("repository-baseline.json")) {
    // Issuance can stop after publishing the manifest but before the first baseline.
    const executed = [
      "result.json",
      "received-result.json",
      "command-input.json",
      "accepted-result.json",
      "repository-commit-intent.json",
      "repository-followup-commit-intent.json",
      "repository-evidence.json",
    ].some((name) => files.has(name));
    if (!executed) return false;
    throw new CliError({
      code: "E_VALIDATION",
      message:
        "The original repository baseline is missing from an exchange with execution evidence.",
      context: withDiagnosticContext(
        {
          reason_code: "canonical_repository_baseline_missing",
          task_id: current.task_id,
          work_order_id: current.work_order_id,
        },
        {
          state: "Execution evidence exists without its original repository baseline.",
          likelyCause: "The exchange is incomplete.",
          hint: "Preserve the exchange and working files. Stop for operator review. Do not recreate the baseline or resubmit the answer.",
          nextAction: {
            command: "git status --short --untracked-files=all",
            reason: "inspect index and working tree without changing staged paths",
          },
        },
      ),
    });
  }
  const saved = await readKernelRepositoryBaseline(directory);
  if (k.kernelDigest(saved) !== k.kernelDigest(current)) {
    await assertNoSavedStagingConflict(command, saved, current, "reissue");
    throw new Error("Canonical repository baseline differs from the original exchange");
  }
  return true;
}
