import type * as AutoCommit from "./internal/auto-commit.js";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { cleanGitEnv } from "@agentplane/testkit/cli-core-pr-flow";
import * as provider from "./internal/change-request-provider.js";
import { runPrOpenSync } from "./internal/sync-open-step.js";
import type { PrSyncCommonState } from "./internal/sync-model.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CommandContext } from "../shared/task-backend.js";
import { buildObservedChangeRequestMeta, buildOpenedPrMeta } from "../shared/pr-meta.js";

const mocks = vi.hoisted(() => ({
  loadTaskCommandContext: vi.fn(),
  syncPrArtifacts: vi.fn(),
  maybeAutoCommitTaskPrArtifacts: vi.fn(),
  preparePrPublication: vi.fn(),
  pushTaskBranchUpstreamIfConfigured: vi.fn(),
  resolvePrFlowStatus: vi.fn(),
}));

vi.mock("../../runtime/task-execution-context/index.js", () => ({
  loadTaskCommandContext: mocks.loadTaskCommandContext,
}));
vi.mock("./internal/sync.js", () => ({ syncPrArtifacts: mocks.syncPrArtifacts }));
vi.mock("./internal/auto-commit.js", async (original) => ({
  ...(await original<typeof AutoCommit>()),
  preparePrPublication: mocks.preparePrPublication,
  maybeAutoCommitTaskPrArtifacts: mocks.maybeAutoCommitTaskPrArtifacts,
}));
vi.mock("./branch-publication.js", () => ({
  pushTaskBranchUpstreamIfConfigured: mocks.pushTaskBranchUpstreamIfConfigured,
}));
vi.mock("./flow-status.js", () => ({ resolvePrFlowStatus: mocks.resolvePrFlowStatus }));

import { cmdPrOpen } from "./open.js";

const taskId = "202610271638-AX942H";
const branch = `task/${taskId}/publication`;
const prDir = `/repo/.agentplane/tasks/${taskId}/pr`;

function syncedMeta(prNumber?: number) {
  return {
    branch,
    base: "main",
    ...(prNumber ? { pr_number: prNumber } : {}),
  };
}

function syncResult(prNumber?: number) {
  return {
    meta: syncedMeta(prNumber),
    prDir,
    resolved: { gitRoot: "/repo" },
    openOutcome: prNumber ? { action: "created", message: `created #${prNumber}` } : null,
  };
}

describe("native PR publication artifact convergence", () => {
  const statusChangedPaths = vi.fn();
  const getTask = vi.fn();
  const ctx = {
    resolvedProject: { gitRoot: "/repo" },
    config: {
      paths: { workflow_dir: ".agentplane/tasks", tasks_path: ".agentplane/tasks.json" },
    },
    git: { statusChangedPaths },
    taskBackend: { getTask },
  } as unknown as CommandContext;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.preparePrPublication.mockResolvedValue(vi.fn().mockResolvedValue(undefined));
    statusChangedPaths.mockResolvedValue([]);
    getTask.mockResolvedValue({ id: taskId, revision: 1 });
    mocks.loadTaskCommandContext.mockResolvedValue({
      command: ctx,
      execution: { selected_mode: "branch_pr", base_ref: "main" },
    });
    mocks.syncPrArtifacts
      .mockResolvedValueOnce(syncResult())
      .mockResolvedValueOnce(syncResult(6947));
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValue("b".repeat(40));
    mocks.pushTaskBranchUpstreamIfConfigured.mockResolvedValue(true);
    mocks.resolvePrFlowStatus.mockResolvedValue({
      pr: { state: "OPEN", prNumber: 6947 },
      publication: { state: "aligned" },
    });
  });

  it("commits the observed PR link after creation and publishes the final head", async () => {
    const first = {
      head: "a".repeat(40),
      ref: `refs/heads/${branch}`,
      fetch: "origin-url",
      push: "origin-url",
    };
    const final = { ...first, head: "b".repeat(40) };
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValueOnce(first.head);
    for (const reviewed of [first, final]) {
      mocks.preparePrPublication.mockResolvedValueOnce(
        Object.assign(vi.fn().mockResolvedValue(undefined), { reviewed }),
      );
    }
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.maybeAutoCommitTaskPrArtifacts).toHaveBeenCalledTimes(2);
    expect(mocks.preparePrPublication).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expectedHead: first.head }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(2);
    expect(mocks.preparePrPublication).toHaveBeenLastCalledWith(
      expect.objectContaining({ previous: first, expectedHead: final.head }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ reviewed: first }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ reviewed: final }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenLastCalledWith(
      expect.objectContaining({ branch, prNumber: 6947 }),
    );
    expect(mocks.resolvePrFlowStatus).toHaveBeenCalledTimes(1);
    expect(mocks.syncPrArtifacts).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ remoteMode: "sync-only" }),
    );
    expect(mocks.preparePrPublication).toHaveBeenCalled();
    const hostedCall = mocks.syncPrArtifacts.mock.calls[1]?.[0] as
      { beforeWrite?: unknown } | undefined;
    expect(typeof hostedCall?.beforeWrite).toBe("function");
    expect(mocks.syncPrArtifacts).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ remoteMode: "auto" }),
    );
  });

  it("does not create a second commit or push when the linked PR artifacts are unchanged", async () => {
    mocks.syncPrArtifacts.mockReset();
    mocks.syncPrArtifacts
      .mockResolvedValueOnce(syncResult(6947))
      .mockResolvedValueOnce(syncResult(6947));
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValue(false);

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.maybeAutoCommitTaskPrArtifacts).toHaveBeenCalledTimes(2);
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(1);
    expect(mocks.resolvePrFlowStatus).toHaveBeenCalledTimes(1);
  });

  it("rejects a claim changed during payload verification", async () => {
    mocks.preparePrPublication.mockResolvedValue(
      vi.fn().mockImplementation(() => {
        getTask.mockResolvedValue({ id: taskId, revision: 2 });
        return Promise.resolve();
      }),
    );
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("Publication task authority changed");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
  });

  it("rejects a concurrent canonical task claim before publication", async () => {
    getTask
      .mockResolvedValueOnce({ id: taskId, revision: 1 })
      .mockResolvedValue({ id: taskId, revision: 2 });
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("Publication task authority changed");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
    expect(mocks.syncPrArtifacts).toHaveBeenCalledTimes(1);
  });

  it("preserves metadata and updated_at when the same hosted PR is observed again", () => {
    const observed = {
      prNumber: 6947,
      prUrl: "https://github.com/basilisk-labs/agentplane/pull/6947",
      status: "OPEN" as const,
      mergedAt: null,
      mergeCommit: null,
      base: "main",
      baseSha: "base-head",
      headSha: "branch-head",
      headRef: branch,
    };
    const first = buildObservedChangeRequestMeta({
      meta: buildOpenedPrMeta({
        taskId,
        branch,
        base: "main",
        previousMeta: null,
        at: "2026-10-27T16:00:00Z",
      }),
      observed,
      at: "2026-10-27T16:01:00Z",
    });
    const second = buildObservedChangeRequestMeta({
      meta: buildOpenedPrMeta({
        taskId,
        branch,
        base: "main",
        previousMeta: first,
        at: "2026-10-27T16:02:00Z",
      }),
      observed,
      at: "2026-10-27T16:02:00Z",
    });

    expect(second).toEqual(first);
    expect(second.updated_at).toBe("2026-10-27T16:01:00Z");
  });

  it("fails before a second push when the final PR artifact cannot be committed", async () => {
    statusChangedPaths.mockResolvedValue([`.agentplane/tasks/${taskId}/pr/meta.json`]);
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("uncommitted task artifacts");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(1);
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("does not claim success when the final artifact head cannot be published", async () => {
    mocks.pushTaskBranchUpstreamIfConfigured
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("push rejected"));

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("push rejected");
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("does not claim success when the hosted PR head differs from the published head", async () => {
    mocks.resolvePrFlowStatus.mockResolvedValue({
      pr: { state: "OPEN", prNumber: 6947 },
      publication: { state: "hosted_mismatch" },
    });

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("does not confirm the final local and upstream head");
  });

  it("keeps failed hosted creation staged without inventing a PR identity", async () => {
    mocks.syncPrArtifacts.mockReset();
    mocks.syncPrArtifacts.mockResolvedValueOnce(syncResult()).mockResolvedValueOnce({
      ...syncResult(),
      openOutcome: { action: "staged", message: "hosted creation unavailable" },
    });

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenLastCalledWith(
      expect.objectContaining({ prNumber: null }),
    );
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("keeps sync-only mode local and does not publish or read hosted state", async () => {
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", syncOnly: true, quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.syncPrArtifacts).toHaveBeenCalledTimes(1);
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });
});

describe("exact provider write boundary", () => {
  it.each(["observation", "uncertain", "uncertain-absent"] as const)(
    "rejects a materialized HEAD changed during %s before creation",
    async (phase) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "publication-provider-drift-"));
      const git = async (...args: string[]) => {
        const result = await promisify(execFile)("git", args, { cwd: root, env: cleanGitEnv() });
        return result.stdout.trim();
      };
      try {
        await git("init", "-b", "main");
        await git("config", "user.name", "Test");
        await git("config", "user.email", "test@example.invalid");
        await git("commit", "--allow-empty", "-m", "seed");
        await git("switch", "-c", branch);
        const head = await git("rev-parse", "HEAD");
        const remote = path.join(root, "remote.git");
        await git("init", "--bare", remote);
        await git("remote", "add", "origin", remote);
        await git("push", "origin", branch);
        const dir = path.join(root, "pr");
        await mkdir(dir);
        await writeFile(path.join(dir, "review.md"), "Review\n");
        const identity = {
          provider: "github",
          hostname: "example.invalid",
          remote: "origin",
          sourceProject: "owner/repo",
          targetProject: "owner/repo",
          sourceUrl: remote,
          targetUrl: remote,
        };
        vi.spyOn(provider, "resolveChangeRequestIdentity").mockResolvedValue(identity);
        const observe = vi
          .spyOn(provider, "observeExistingChangeRequestByBranch")
          .mockImplementation(async () => {
            if (phase === "observation")
              await git("commit", "--allow-empty", "-m", "unreviewed concurrent payload");
            return phase === "uncertain"
              ? ({
                  state: "found",
                  pr: {
                    headSha: head,
                    headRef: branch,
                    base: "main",
                    title: "Different",
                    body: "Different",
                  },
                } as never)
              : ({ state: "absent" } as never);
          });
        let writes = 0;
        const create = vi
          .spyOn(provider, "tryCreateChangeRequest")
          .mockImplementation(async (request) => {
            await request.beforeWrite?.({
              identity: request.identity,
              branch: request.branch,
              baseBranch: request.baseBranch,
              title: request.title,
              body: request.body,
            });
            writes++;
            return {
              observed: null,
              stagedReason: "fake provider",
              artifactState: "remote_failed",
            };
          });
        const common = {
          task: {
            id: taskId,
            title: "Exact payload",
            status: "DOING",
            description: "Fixture",
            priority: "medium",
            owner: "CODER",
            depends_on: [],
            tags: [],
            extensions: {},
          },
          resolved: { gitRoot: root },
          workflowDir: ".agentplane/tasks",
          tasksPath: ".agentplane/tasks.json",
          prDir: dir,
          metaPath: path.join(dir, "meta.json"),
          diffstatPath: path.join(dir, "diffstat.txt"),
          notesPath: path.join(dir, "notes.md"),
          verifyLogPath: path.join(dir, "verify.log"),
          reviewPath: path.join(dir, "review.md"),
          githubTitlePath: path.join(dir, "github-title.txt"),
          githubBodyPath: path.join(dir, "github-body.md"),
          artifactsLanguage: "en",
          existingMeta: null,
          relatedTaskIds: [],
          handoffNotes: [],
          now: "2026-12-11T05:30:00Z",
          createdAt: "2026-12-11T05:30:00Z",
          branch,
          baseBranch: "main",
          headSha: head,
          artifactRefresh: false,
          providerBaseBranch: "main",
          reviewedPublicationBase: { comparisonBase: "main", providerBase: "main" },
        } as PrSyncCommonState;
        observe.mockResolvedValueOnce({ state: "absent" } as never);
        const materialized = await runPrOpenSync(common, { remoteMode: "sync-only" });
        if (phase.startsWith("uncertain"))
          common.existingMeta = {
            ...materialized.meta,
            artifact_state: "remote_failed",
            artifact_state_reason:
              "GitHub create outcome uncertain; reconcile before another attempt",
          };
        observe.mockClear();
        const actualAutoCommit = await vi.importActual<typeof AutoCommit>(
          "./internal/auto-commit.js",
        );
        mocks.preparePrPublication.mockImplementation(actualAutoCommit.preparePrPublication);
        const binding = await actualAutoCommit.preparePrPublication({
          gitRoot: root,
          branch,
          expectedHead: head,
          artifactDirectory: dir,
        });
        const outcome = await runPrOpenSync(common, {
          remoteMode: "auto",
          beforeWrite: binding,
        }).catch((error: unknown) => error);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(writes, "provider writes must remain zero after HEAD drift").toBe(0);
        expect(create).toHaveBeenCalledTimes(phase.startsWith("uncertain") ? 0 : 1);
        expect(outcome).toBeInstanceOf(Error);
      } finally {
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
