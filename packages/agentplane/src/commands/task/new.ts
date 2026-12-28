import { readCreationSnapshot } from "./new-snapshot.js";
import path from "node:path";
import { createCanonicalTask } from "./kernel-create.js";
import {
  createTaskExecutionBaseIdentity,
  setMarkdownSection,
  TASK_EXECUTION_CONTEXT_EXTENSION_KEY,
  taskExecutionBaseFromExtensions,
  withTaskReadmeTransaction,
} from "@agentplaneorg/core/tasks";
import type { TaskExecutionContract, TaskExecutionRouteRequest } from "@agentplaneorg/core/tasks";
import { gitCurrentBranch, gitRevParse } from "@agentplaneorg/core/git";

import { mapBackendError } from "../../cli/error-map.js";
import { backendNotSupportedMessage, warnMessage } from "../../cli/output.js";
import {
  createClarificationContract,
  createTaskGraphDraft,
  createTaskIntakeContext,
  materializeTaskGraphDraft,
} from "../../runtime/task-intake/index.js";
import { makeReadOnlyExecutionContext } from "../../runtime/execution-context.js";
import { resolveCommonGitDirectory } from "../../shared/env.js";
import { CliError } from "../../shared/errors.js";
import {
  backendUsesLocalTaskStore,
  loadCommandContext,
  resolvePrimaryCheckoutCommandContext,
  type CommandContext,
} from "../shared/task-backend.js";
import type { TaskMutationResult } from "../shared/task-mutation.js";
import type { TaskData } from "../../backends/task-backend/shared/types.js";
import {
  MUTATION_SCOPE_VALUES,
  RISK_FLAG_VALUES,
  TASK_KIND_VALUES,
} from "../../backends/task-backend/shared/domain-values.js";
import {
  ensureTaskDependsOnGraphIsAcyclic,
  nowIso,
  requiresVerifyStepsByPrimary,
  resolvePrimaryTag,
  warnIfUnknownOwner,
} from "./shared.js";
import { resolveLogicalRepositoryIdentity } from "./execution-authority-context.js";
import {
  buildDefaultVerifyStepsSection,
  defaultTaskDocV3,
  TASK_DOC_VERSION_V3,
} from "./doc-template.js";
import { formatDuplicateTaskMessage, listOpenTaskDuplicates } from "./new-duplicates.js";
import { resolveTaskExecutionContract } from "../../runtime/task-routing/index.js";
import { assertSupportedDeclaredTaskChecks } from "../shared/declared-check.js";
import {
  resolveExplicitExecutionContract,
  type ExecutionContractInputs,
} from "./execution-contract-intake.js";

export type TaskNewParsed = ExecutionContractInputs & {
  title: string;
  description: string;
  owner: string;
  priority: "low" | "normal" | "med" | "high";
  tags: string[];
  taskKind?: TaskData["task_kind"];
  mutationScope?: TaskData["mutation_scope"];
  riskFlags?: NonNullable<TaskData["risk_flags"]>;
  route?: TaskExecutionRouteRequest;
  executionContract?: TaskExecutionContract;
  extensions?: TaskData["extensions"];
  suppliedPlan?: unknown;
  dependsOn: string[];
  verify: string[];
  taskDocSections?: Partial<Record<"Plan" | "Verify Steps" | "Rollback Plan" | "Findings", string>>;
  allowDuplicate: boolean;
};

export type TaskCreationResult = TaskMutationResult;

function dedupeTrimmed(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = String(raw ?? "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function validateOptionalEnum<T extends string>(
  flag: string,
  value: T | undefined,
  allowed: Set<string>,
): T | undefined {
  if (!value) return undefined;
  if (allowed.has(value)) return value;
  throw new CliError({
    exitCode: 2,
    code: "E_USAGE",
    message: `Invalid value for --${flag}: ${value}.`,
  });
}

function validateEnumArray<T extends string>(flag: string, values: T[], allowed: Set<string>): T[] {
  const out = dedupeTrimmed(values) as T[];
  const invalid = out.find((value) => !allowed.has(value));
  if (invalid) {
    throw new CliError({
      exitCode: 2,
      code: "E_USAGE",
      message: `Invalid value for --${flag}: ${invalid}.`,
    });
  }
  return out;
}

const CONTROLLED_OPS_RISK_FLAGS = new Set(["credentials", "deploy", "security", "external_system"]);

function assertCompleteControlledOpsIntent(
  task: Pick<TaskNewParsed, "tags" | "taskKind" | "mutationScope" | "riskFlags">,
): void {
  const declaresOps =
    task.tags.some((tag) => tag.toLowerCase() === "ops") ||
    task.taskKind === "ops" ||
    task.mutationScope === "ops";
  if (!declaresOps) return;

  const missing: string[] = [];
  if (task.taskKind !== "ops") missing.push("--task-kind ops");
  if (task.mutationScope !== "ops") missing.push("--mutation-scope ops");
  if (!(task.riskFlags ?? []).some((risk) => CONTROLLED_OPS_RISK_FLAGS.has(risk))) {
    missing.push("--risk <credentials|deploy|security|external_system>");
  }
  if (missing.length === 0) return;

  throw new CliError({
    exitCode: 2,
    code: "E_USAGE",
    message:
      "Incomplete controlled ops intent. Tasks tagged or declared as ops must provide " +
      "--task-kind ops, --mutation-scope ops, and at least one controlled ops --risk. " +
      `Missing or incompatible: ${missing.join(", ")}.`,
  });
}

function sanitizeTaskNewParsed(p: TaskNewParsed): TaskNewParsed {
  const title = p.title.trim();
  if (!title)
    throw new CliError({
      exitCode: 2,
      code: "E_USAGE",
      message: "Invalid value for --title: empty.",
    });
  const description = p.description.trim();
  if (!description) {
    throw new CliError({
      exitCode: 2,
      code: "E_USAGE",
      message: "Invalid value for --description: empty.",
    });
  }
  const owner = p.owner.trim();
  if (!owner)
    throw new CliError({
      exitCode: 2,
      code: "E_USAGE",
      message: "Invalid value for --owner: empty.",
    });
  const tags = dedupeTrimmed(p.tags);
  if (tags.length === 0) {
    throw new CliError({
      exitCode: 2,
      code: "E_USAGE",
      message: "Invalid value for --tag: provide at least one non-empty tag.",
    });
  }
  const dependsOn = dedupeTrimmed(p.dependsOn);
  const verify = dedupeTrimmed(p.verify);
  assertSupportedDeclaredTaskChecks(verify);
  const taskKind = validateOptionalEnum("task-kind", p.taskKind, TASK_KIND_VALUES);
  const mutationScope = validateOptionalEnum(
    "mutation-scope",
    p.mutationScope,
    MUTATION_SCOPE_VALUES,
  );
  const riskFlags = validateEnumArray("risk", p.riskFlags ?? [], RISK_FLAG_VALUES);
  const route = p.route ?? "auto";

  assertCompleteControlledOpsIntent({ tags, taskKind, mutationScope, riskFlags });

  return {
    ...p,
    title,
    description,
    owner,
    tags,
    taskKind,
    mutationScope,
    riskFlags,
    route,
    ...(p.extensions ? { extensions: structuredClone(p.extensions) } : {}),
    ...(p.taskDocSections ? { taskDocSections: structuredClone(p.taskDocSections) } : {}),
    dependsOn,
    verify,
  };
}

export async function runTaskNewParsed(opts: {
  ctx?: CommandContext;
  cwd: string;
  rootOverride?: string;
  parsed: TaskNewParsed;
  printTaskId?: boolean;
}): Promise<TaskCreationResult> {
  const p = sanitizeTaskNewParsed(opts.parsed);
  try {
    const currentCtx =
      opts.ctx ??
      (await loadCommandContext({ cwd: opts.cwd, rootOverride: opts.rootOverride ?? null }));
    const primaryCtx = await resolvePrimaryCheckoutCommandContext(currentCtx);
    const ctx =
      primaryCtx.config.workflow_mode === "branch_pr" && backendUsesLocalTaskStore(primaryCtx)
        ? primaryCtx
        : currentCtx;
    const creationLockPath = path.join(
      ctx.resolvedProject.gitRoot,
      ctx.config.paths.workflow_dir,
      ".task-create",
      "README.md",
    );
    const createUnderLock = async () => {
      await ctx.taskBackend.assertLocalMutationReady?.();
      const creationHead = await gitRevParse(ctx.resolvedProject.gitRoot, ["HEAD^{commit}"]).catch(
        () => null,
      );
      const creationBranch = creationHead
        ? await gitCurrentBranch(ctx.resolvedProject.gitRoot).catch(() => null)
        : null;
      const repositoryIdentity = await resolveLogicalRepositoryIdentity({
        git_root: ctx.resolvedProject.gitRoot,
        task: {},
      });
      const extensions = taskExecutionBaseFromExtensions(p.extensions)
        ? p.extensions
        : creationHead && creationBranch
          ? {
              ...(p.extensions ?? {}),
              [TASK_EXECUTION_CONTEXT_EXTENSION_KEY]: createTaskExecutionBaseIdentity({
                base_ref: creationBranch,
                base_sha: creationHead,
                source: "creation_checkout",
                repository_identity: repositoryIdentity,
              }),
            }
          : p.extensions;
      const snapshot = await readCreationSnapshot(ctx);
      const existingTasks = snapshot?.tasks ?? (await ctx.taskBackend.listTasks());
      const duplicateTasks = listOpenTaskDuplicates(existingTasks, p.title, snapshot?.unverified);
      if (duplicateTasks.some(({ task }) => snapshot?.unverified.has(task.id)))
        throw new CliError({
          exitCode: 3,
          code: "E_VALIDATION",
          message: "Title overlaps an unverified historical task.",
        });
      const exactDuplicateTasks = duplicateTasks.filter((match) => match.severity === "exact");
      if (exactDuplicateTasks.length > 0 && !p.allowDuplicate) {
        throw new CliError({
          exitCode: 3,
          code: "E_VALIDATION",
          message: formatDuplicateTaskMessage(exactDuplicateTasks, false, "blocked"),
        });
      }
      if (duplicateTasks.length > 0) {
        process.stderr.write(
          `${warnMessage(formatDuplicateTaskMessage(duplicateTasks, p.allowDuplicate, "warning"))}\n`,
        );
      }
      const suffixLength = ctx.config.tasks.id_suffix_length_default;
      if (!ctx.taskBackend.generateTaskId) {
        throw new CliError({
          exitCode: 3,
          code: "E_VALIDATION",
          message: backendNotSupportedMessage("generateTaskId()"),
        });
      }
      const taskId = await ctx.taskBackend.generateTaskId({ length: suffixLength, attempts: 1000 });
      const executionContext = await makeReadOnlyExecutionContext(ctx);
      const createdAt = nowIso();
      let taskDoc = defaultTaskDocV3({ title: p.title, description: p.description });
      for (const [section, text] of Object.entries(p.taskDocSections ?? {})) {
        if (typeof text === "string" && text.trim()) {
          taskDoc = setMarkdownSection(taskDoc, section, text.trim());
        }
      }

      const spikeTag = (ctx.config.tasks.verify.spike_tag ?? "spike").trim().toLowerCase();
      const primary = resolvePrimaryTag(p.tags, ctx);
      if (primary.usedFallback) {
        process.stderr.write(
          `${warnMessage(
            `primary tag not found in task tags; using fallback primary=${primary.primary}`,
          )}\n`,
        );
      }
      const requiresVerifySteps = requiresVerifyStepsByPrimary(p.tags, ctx.config);
      await warnIfUnknownOwner(ctx, p.owner);
      snapshot?.checkDependencies(taskId, p.dependsOn);
      await ensureTaskDependsOnGraphIsAcyclic({
        backend: ctx.taskBackend,
        snapshot: snapshot?.tasks,
        taskId,
        dependsOn: p.dependsOn,
      });
      if (requiresVerifySteps && !p.taskDocSections?.["Verify Steps"]?.trim()) {
        taskDoc = setMarkdownSection(
          taskDoc,
          "Verify Steps",
          buildDefaultVerifyStepsSection({
            primary: primary.primary,
            verifyCommands: p.verify,
          }),
        );
        process.stderr.write(
          `${warnMessage(
            "task requires Verify Steps by primary tag; seeded a PLANNER fallback ## Verify Steps scaffold in README (replace with task-specific acceptance coverage when available)",
          )}\n`,
        );
      }
      const hasSpike = p.tags.some((tag) => tag.trim().toLowerCase() === spikeTag);
      const hasImplementationTags = requiresVerifyStepsByPrimary(p.tags, ctx.config);
      if (hasSpike && hasImplementationTags) {
        process.stderr.write(
          `${warnMessage(
            "spike is combined with a primary tag that requires verify steps; consider splitting spike vs implementation tasks",
          )}\n`,
        );
      }

      const intakeContext = createTaskIntakeContext({
        runtime: executionContext.taskIntake,
        source: {
          id: "task_new",
          detail: "task new",
        },
        requested_outcome: p.title,
        requested_owner: p.owner,
        requested_tags: p.tags,
        requested_verify: p.verify,
        requested_dependencies: p.dependsOn,
        inputs: [
          {
            kind: "text",
            label: "description",
            value: p.description,
            required: true,
          },
        ],
      });
      const clarification = createClarificationContract({
        context: intakeContext,
      });
      const routeTask = {
        task_kind: p.taskKind,
        mutation_scope: p.mutationScope,
        risk_flags: p.riskFlags,
      };
      const executionContract =
        p.executionContract ??
        (p.taskKind !== undefined ||
        p.mutationScope !== undefined ||
        [p.scopeRoots, p.repositoryEffects, p.externalEffects, p.capabilities, p.resources].some(
          (values) => values && values.length > 0,
        )
          ? resolveExplicitExecutionContract({ config: ctx.config, parsed: p, intent: p })
          : resolveTaskExecutionContract({
              config: ctx.config,
              requestedMode: p.route,
              task: routeTask,
            }));
      const draft = createTaskGraphDraft({
        context: intakeContext,
        clarification,
        summary: p.title,
        tasks: [
          {
            draft_id: "task_1",
            title: p.title,
            description: p.description,
            owner: p.owner,
            priority: p.priority,
            origin: { system: "manual" },
            tags: p.tags,
            ...(p.taskKind ? { task_kind: p.taskKind } : {}),
            ...(p.mutationScope ? { mutation_scope: p.mutationScope } : {}),
            ...(p.riskFlags && p.riskFlags.length > 0 ? { risk_flags: p.riskFlags } : {}),
            execution_route: {
              schema_version: 1,
              requested_mode: p.route ?? "auto",
              selected_mode: executionContract.selected_mode,
              repository_mode: executionContract.repository_mode,
              reason_codes: [...executionContract.reason_codes],
              frozen: true,
            },
            execution_contract: executionContract,
            ...(extensions ? { extensions } : {}),
            depends_on: p.dependsOn,
            verify: p.verify,
            doc: taskDoc,
            doc_version: TASK_DOC_VERSION_V3,
            id_source: "generated",
          },
        ],
      });
      const materialization = await materializeTaskGraphDraft({
        draft,
        task_ids: {
          task_1: taskId,
        },
        created_at: createdAt,
      });
      const task = materialization.tasks[0]?.task;
      if (!task) {
        throw new CliError({
          exitCode: 3,
          code: "E_VALIDATION",
          message: "Task intake materialization unexpectedly produced no tasks.",
        });
      }

      await snapshot?.revalidate();
      const created = await createCanonicalTask(ctx, task, p.suppliedPlan);
      if (opts.printTaskId !== false) process.stdout.write(`${created.task_id}\n`);
      return {
        task_id: created.task_id,
        revision: created.revision,
        backend_id: created.backend_id,
        artifact_paths: created.artifact_paths,
      };
    };
    const options = backendUsesLocalTaskStore(ctx)
      ? {
          candidateDirectory: await resolveCommonGitDirectory(ctx.resolvedProject.gitRoot),
          timeoutMs: 60_000,
          retryMs: 100,
        }
      : undefined;
    return await withTaskReadmeTransaction(creationLockPath, createUnderLock, options);
  } catch (err) {
    throw mapBackendError(err, { command: "task new", root: opts.rootOverride ?? null });
  }
}
