import { mkdir } from "node:fs/promises";
import path from "node:path";

import { findFrameworkCheckout } from "../../../bin/runtime-context.js";
import { mapBackendError } from "../../cli/error-map.js";
import { fileExists } from "../../cli/fs-utils.js";
import { createCliEmitter } from "../../cli/output.js";
import { CliError } from "../../shared/errors.js";
import { execFileAsync } from "@agentplaneorg/core/process";
import {
  gitEnv,
  gitListTaskBranches,
  parseTaskIdFromBranch,
  taskBranchName,
} from "@agentplaneorg/core/git";
import { taskExecutionBaseFromExtensions } from "@agentplaneorg/core/tasks";
import type { TaskData } from "../../backends/task-backend.js";
import { resolveLogicalRepositoryIdentity } from "../task/execution-authority-context.js";
import { PolicyEngine } from "../../policy/engine.js";
import { hasManagedHookFiles } from "../hooks/shared.js";
import { gitBranchExists, gitCurrentBranch } from "../shared/git-ops.js";
import { throwIfPolicyDecisionDenied } from "../shared/policy-deny.js";
import { isPathWithin } from "../shared/path.js";
import {
  assertCanonicalWorktreeCreationRoot,
  assertSingleTaskWorktreeRegistration,
} from "../shared/worktree-topology.js";
import {
  ensureBranchPrBaseCheckout,
  resolveBranchPrLifecycleContext,
} from "../shared/branch-pr-context.js";
import {
  loadBackendTask,
  loadCommandContext,
  type CommandContext,
} from "../shared/task-backend.js";

import { ensurePlanApprovedIfRequired } from "../task/shared.js";

import { validateWorkAgent, validateWorkSlug } from "./internal/work-validate.js";
import {
  directWorkLockPath,
  ensureGitClean,
  readDirectWorkLock,
  writeDirectWorkLock,
} from "./work-start.direct.js";
import { ensureCurrentBaseBranch } from "./work-start.git.js";
import { materializeHookShimForWorktree } from "./work-start.hook-shim.js";
import { canCompactTaskHistory, checkoutCompactTaskHistory } from "./work-start.compact-tasks.js";
import {
  materializeLocalBackendReadmesForWorktree,
  materializeRepoLocalDistForWorktree,
  materializeRepoLocalInstallLayoutForWorktree,
} from "./work-start.materialize.js";

async function ensureSingleTaskBranchOwnership(opts: {
  gitRoot: string;
  taskPrefix: string;
  taskId: string;
  branchName: string;
}): Promise<void> {
  const branches = await gitListTaskBranches(opts.gitRoot, opts.taskPrefix);
  const ownedBranches = branches.filter(
    (branch) =>
      parseTaskIdFromBranch(opts.taskPrefix, branch) === opts.taskId && branch !== opts.branchName,
  );
  if (ownedBranches.length === 0) return;
  throw new CliError({
    exitCode: 5,
    code: "E_GIT",
    message:
      `Task ${opts.taskId} already has active branch ownership: ${ownedBranches.join(", ")}. ` +
      "Finish or clean up that branch before starting another worktree for the same task.",
  });
}

/** A stored native base permits primary-checkout preparation without checking it out. */
async function hasAdmittedFrozenBase(opts: {
  gitRoot: string;
  task: TaskData;
  baseBranch: string;
  baseSha?: string;
}): Promise<boolean> {
  const frozen = taskExecutionBaseFromExtensions(opts.task.extensions);
  if (!frozen || frozen.source === "legacy" || !frozen.repository_identity) return false;
  if (frozen.base_ref !== opts.baseBranch || frozen.base_sha !== opts.baseSha) {
    throw new CliError({
      code: "E_GIT",
      message: "Worktree preparation must use the exact admitted task execution base.",
    });
  }
  await resolveLogicalRepositoryIdentity({
    git_root: opts.gitRoot,
    task: opts.task,
    create_if_missing: false,
  });
  // Verify both commit type and ancestry. A moving base may advance, but must not
  // silently substitute a rewritten or unrelated history for the admitted base.
  await execFileAsync(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${frozen.base_sha}^{commit}`],
    {
      cwd: opts.gitRoot,
      env: gitEnv(),
    },
  );
  await execFileAsync("git", ["merge-base", "--is-ancestor", frozen.base_sha, opts.baseBranch], {
    cwd: opts.gitRoot,
    env: gitEnv(),
  });
  return true;
}

export async function cmdWorkStart(opts: {
  ctx?: CommandContext;
  cwd: string;
  rootOverride?: string;
  taskId: string;
  agent: string;
  slug: string;
  worktree: boolean;
  base?: string;
  baseSha?: string;
  workflowMode?: "direct" | "branch_pr";
  quiet?: boolean;
}): Promise<number> {
  try {
    const output = createCliEmitter();
    validateWorkAgent(opts.agent);
    validateWorkSlug(opts.slug);

    const ctx =
      opts.ctx ??
      (await loadCommandContext({ cwd: opts.cwd, rootOverride: opts.rootOverride ?? null }));
    const resolved = ctx.resolvedProject;
    const config = ctx.config;
    const mode = opts.workflowMode ?? config.workflow_mode;
    if (mode !== "branch_pr" && opts.worktree) {
      throw new CliError({
        exitCode: 2,
        code: "E_USAGE",
        message: `--worktree is only supported in workflow_mode=branch_pr (current: ${mode}).`,
      });
    }
    if (mode === "branch_pr" && !opts.worktree) {
      throw new CliError({
        exitCode: 2,
        code: "E_USAGE",
        message: "--worktree is required when workflow_mode=branch_pr.",
      });
    }

    const { task } = await loadBackendTask({
      ctx,
      cwd: opts.cwd,
      rootOverride: opts.rootOverride,
      taskId: opts.taskId,
    });
    ensurePlanApprovedIfRequired(task, config);
    throwIfPolicyDecisionDenied(
      new PolicyEngine().evaluate({
        action: "work_start",
        phase: "implement",
        config,
        taskId: task.id,
        task: {
          status: task.status,
          planApprovalState: task.plan_approval?.state ?? null,
          verificationState: task.verification?.state ?? null,
          workflowMode: mode,
        },
        git: { stagedPaths: [] },
      }),
    );

    const currentBranch = await gitCurrentBranch(resolved.gitRoot);

    // direct mode: single-stream, no task branches.
    if (mode === "direct") {
      await ensureGitClean(resolved.gitRoot);

      const existingLock = await readDirectWorkLock(resolved.agentplaneDir);
      if (existingLock && existingLock.task_id !== opts.taskId) {
        throw new CliError({
          exitCode: 2,
          code: "E_USAGE",
          message:
            `Another task is already active in this workspace (workflow_mode=direct): ${existingLock.task_id}. ` +
            `Finish it first, or delete ${path.relative(resolved.gitRoot, directWorkLockPath(resolved.agentplaneDir))} to override.`,
        });
      }

      await writeDirectWorkLock(resolved.agentplaneDir, {
        task_id: opts.taskId,
        agent: opts.agent,
        slug: opts.slug.trim(),
        branch: currentBranch,
        started_at: new Date().toISOString(),
      });

      if (!opts.quiet) {
        output.success("work start", opts.taskId, `mode=direct branch=${currentBranch}`);
      }
      return 0;
    }

    let baseRef = currentBranch;
    if (mode === "branch_pr") {
      const lifecycleContext = await resolveBranchPrLifecycleContext({
        cwd: opts.cwd,
        rootOverride: opts.rootOverride ?? null,
        gitRoot: resolved.gitRoot,
        workflowMode: mode,
        cliBaseOpt: opts.base ?? null,
        missingBaseMessage: "Base branch could not be resolved (use `agentplane branch base set`).",
      });
      const { baseBranch } = lifecycleContext;
      await assertCanonicalWorktreeCreationRoot({
        gitRoot: resolved.gitRoot,
        baseBranch,
      });
      const admittedFrozenBase = await hasAdmittedFrozenBase({
        gitRoot: resolved.gitRoot,
        task,
        baseBranch,
        baseSha: opts.baseSha,
      });
      if (!admittedFrozenBase) {
        await ensureBranchPrBaseCheckout({
          context: lifecycleContext,
          gitRoot: resolved.gitRoot,
          command: "work start",
          mismatchMessage: `work start must be run on base branch ${baseBranch} (current: ${currentBranch})`,
        });
        await ensureCurrentBaseBranch(resolved.gitRoot, baseBranch);
      }
      baseRef = opts.baseSha ?? baseBranch;
    }

    const prefix = config.branch.task_prefix;
    const branchName = taskBranchName({
      taskPrefix: prefix,
      taskId: opts.taskId,
      slug: opts.slug.trim(),
    });
    await ensureSingleTaskBranchOwnership({
      gitRoot: resolved.gitRoot,
      taskPrefix: prefix,
      taskId: opts.taskId,
      branchName,
    });
    await assertSingleTaskWorktreeRegistration({
      gitRoot: resolved.gitRoot,
      taskPrefix: prefix,
      taskId: opts.taskId,
    });

    const branchExists = await gitBranchExists(resolved.gitRoot, branchName);
    let worktreePath = "";
    if (opts.worktree) {
      const worktreesDir = path.resolve(resolved.gitRoot, config.paths.worktrees_dir);
      if (!isPathWithin(resolved.gitRoot, worktreesDir)) {
        throw new CliError({
          exitCode: 5,
          code: "E_GIT",
          message: `worktrees_dir must be inside the repo: ${worktreesDir}`,
        });
      }
      worktreePath = path.join(worktreesDir, `${opts.taskId}-${opts.slug.trim()}`);
      if (await fileExists(worktreePath)) {
        throw new CliError({
          exitCode: 5,
          code: "E_GIT",
          message: `Worktree path already exists: ${worktreePath}`,
        });
      }
      await mkdir(worktreesDir, { recursive: true });

      const compactTaskHistory = await canCompactTaskHistory({
        backend: ctx.taskBackend,
        repoRoot: resolved.gitRoot,
        workflowDir: config.paths.workflow_dir,
      });
      const worktreeArgs = branchExists
        ? [
            "worktree",
            "add",
            ...(compactTaskHistory ? ["--no-checkout"] : []),
            worktreePath,
            branchName,
          ]
        : [
            "worktree",
            "add",
            ...(compactTaskHistory ? ["--no-checkout"] : []),
            "-b",
            branchName,
            worktreePath,
            baseRef,
          ];
      await execFileAsync("git", worktreeArgs, { cwd: resolved.gitRoot, env: gitEnv() });
      if (compactTaskHistory) {
        await checkoutCompactTaskHistory({ worktreePath, taskId: opts.taskId });
      }
      await materializeLocalBackendReadmesForWorktree({
        backend: ctx.taskBackend,
        repoRoot: resolved.gitRoot,
        worktreePath,
        taskId: opts.taskId,
        workflowDir: config.paths.workflow_dir,
      });
      await materializeRepoLocalDistForWorktree({
        repoRoot: resolved.gitRoot,
        worktreePath,
      });
      await materializeRepoLocalInstallLayoutForWorktree({
        repoRoot: resolved.gitRoot,
        worktreePath,
      });
      // The framework also uses the shim as its repo-local CLI, even without hooks.
      if (
        findFrameworkCheckout(worktreePath)?.repoRoot === path.resolve(worktreePath) ||
        (await hasManagedHookFiles(worktreePath, resolved.gitRoot))
      ) {
        await materializeHookShimForWorktree(worktreePath);
      }
    } else {
      if (branchExists) {
        if (currentBranch !== branchName) {
          await execFileAsync("git", ["checkout", "-q", branchName], {
            cwd: resolved.gitRoot,
            env: gitEnv(),
          });
        }
      } else {
        await execFileAsync("git", ["checkout", "-q", "-b", branchName, baseRef], {
          cwd: resolved.gitRoot,
          env: gitEnv(),
        });
      }
    }

    if (!opts.quiet) {
      output.success(
        "work start",
        branchName,
        opts.worktree ? `worktree=${path.relative(resolved.gitRoot, worktreePath)}` : "",
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw mapBackendError(err, { command: "work start", root: opts.rootOverride ?? null });
  }
}
