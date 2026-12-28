import { execFileSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { mkGitRepoRootWithCommit, writeConfig, mockConfig, tempRepo } from "@agentplane/testkit";
import { LocalBackend } from "../../backends/task-backend.js";
import { runTaskNewParsed } from "./new.js";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { makeTaskFixture } from "@agentplane/testkit/task";
import { loadCommandContext, type CommandContext } from "../shared/task-backend.js";
import { checkCreationDependencies, readCreationSnapshot } from "./new-snapshot.js";
import { listOpenTaskDuplicates } from "./new-duplicates.js";
import { ensureTaskDependsOnGraphIsAcyclic } from "./shared/dependencies.js";

async function expectReplacementRefused(ctx: CommandContext, file: string) {
  const bytes = await readFile(file);
  const original = await lstat(file, { bigint: true });
  const first = await readCreationSnapshot(ctx);
  await first!.revalidate();
  await writeFile(file + ".next", bytes);
  await rename(file + ".next", file);
  const replacement = await lstat(file, { bigint: true });
  expect(replacement.ino).not.toBe(original.ino);
  expect(await readFile(file)).toEqual(bytes);
  await expect(first!.revalidate()).rejects.toThrow("source changed");

  // Retain the file itself while replacing only its parent directory.
  const second = await readCreationSnapshot(ctx);
  const dir = path.dirname(file);
  const held = path.join(path.dirname(path.dirname(dir)), "held-task");
  await rename(dir, held);
  await mkdir(dir);
  await rename(path.join(held, "README.md"), file);
  const retained = await lstat(file, { bigint: true });
  expect(retained.ino).toBe(replacement.ino);
  await expect(second!.revalidate()).rejects.toThrow("source changed");
  await rename(file, path.join(held, "README.md"));
  await rm(dir, { recursive: true });
  await rename(held, dir);
}

const history = makeTaskFixture({
  id: "T-HISTORY",
  title: "Compare retained source scope",
  status: "DONE",
});
const unverified = new Set([history.id]);
it("keeps historical matches for comparison only while retaining verified DONE semantics", () => {
  for (const title of [history.title, history.title + " records"]) {
    expect(listOpenTaskDuplicates([history], title, unverified)).toHaveLength(1);
    expect(listOpenTaskDuplicates([history], title)).toEqual([]);
  }
  expect(listOpenTaskDuplicates([history], "Independent consumer", unverified)).toEqual([]);
});
it("refuses direct and transitive reliance, dangling edges and conflicting ids", () => {
  const child = { id: "T-CHILD", depends_on: [history.id] };
  const graph = [history, child];
  for (const id of [history.id, child.id])
    expect(() => checkCreationDependencies(graph, unverified, "T-NEW", [id])).toThrow(
      "unverified dependency",
    );
  expect(() => checkCreationDependencies([child], unverified, "T-NEW", [])).toThrow(
    "missing historical",
  );
  expect(() => checkCreationDependencies(graph, unverified, history.id, [])).toThrow("conflicting");
  expect(() => checkCreationDependencies(graph, unverified, "T-NEW", [])).not.toThrow();
});
it("checks pre-existing cycles even for an independent task without reading projections", async () => {
  const listTasks = vi.fn();
  const listProjectionTasks = vi.fn();
  await expect(
    ensureTaskDependsOnGraphIsAcyclic({
      backend: { listTasks, listProjectionTasks },
      snapshot: [
        { id: "A", depends_on: ["B"] },
        { id: "B", depends_on: ["A"] },
      ],
      taskId: "C",
      dependsOn: [],
    }),
  ).rejects.toThrow("cycle");
  expect(listTasks).not.toHaveBeenCalled();
  expect(listProjectionTasks).not.toHaveBeenCalled();
});
it("reads cold and stale sources under the same contract and rejects changes before persistence", async () => {
  const repo = await tempRepo({ withDefaultConfig: true, branch: "main" });
  try {
    const ctx = await loadCommandContext({ cwd: repo.root });
    const id = "202601010000-ABCDEF";
    const dir = path.join(repo.root, ".agentplane/tasks", id);
    const file = path.join(dir, "README.md");
    await ctx.taskBackend.writeTask(makeTaskFixture({ id, title: "Alpha", priority: "med" }));
    await expectReplacementRefused(ctx, file);
    const raw = await readFile(file, "utf8");
    const time = new Date(1_700_000_000_000);
    await utimes(file, time, time);
    const first = await readCreationSnapshot(ctx);
    expect(first?.tasks[0]?.title).toBe("Alpha");
    await ctx.taskBackend.listTasks();
    await writeFile(file, raw.replace("Alpha", "Bravo"));
    await utimes(file, time, time);
    const second = await readCreationSnapshot(ctx);
    expect(second?.tasks[0]?.title).toBe("Bravo");
    await expect(first!.revalidate()).rejects.toThrow("source changed");
    await writeFile(file, raw.replace(id, "202601010000-BCDEFG"));
    await expect(readCreationSnapshot(ctx)).rejects.toThrow("identity mismatch");
    await writeFile(file, "invalid");
    await expect(readCreationSnapshot(ctx)).rejects.toThrow();
  } finally {
    await repo.cleanup();
  }
});

it("serializes concurrent duplicate checks with the canonical write", async () => {
  const repo = await tempRepo({ withDefaultConfig: true, branch: "main" });
  try {
    const create = () =>
      runTaskNewParsed({
        cwd: repo.root,
        printTaskId: false,
        parsed: {
          title: "Check concurrent snapshot publication",
          description: "Exercise duplicate check",
          owner: "CODER",
          priority: "med",
          tags: ["code"],
          dependsOn: [],
          verify: [],
          allowDuplicate: false,
        },
      });
    const results = await Promise.allSettled([create(), create()]);
    const winner = results.find((result) => result.status === "fulfilled");
    if (!winner) throw new Error("Expected one successful task creation");
    const id = winner.value.task_id;
    const failure: unknown = results.find((result) => result.status === "rejected")?.reason;
    expect(failure).toMatchObject({ code: "E_VALIDATION", exitCode: 3 });
    if (!(failure instanceof Error)) throw new Error("Expected a duplicate error");
    expect(failure.message).toContain(`exact duplicate open task detected: ${id} (`);
    const ctx = await loadCommandContext({ cwd: repo.root });
    expect(await ctx.taskBackend.listTasks()).toMatchObject([{ id }]);
  } finally {
    await repo.cleanup();
  }
});

it("includes live owners in both passes and routes compact intake through the primary", async () => {
  const root = await mkGitRepoRootWithCommit();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  await writeConfig(
    root,
    mockConfig((config) => {
      config.workflow_mode = "branch_pr";
    }),
  );
  const ctx = await loadCommandContext({ cwd: root });
  const id = "202601010000-ABCDEF";
  const next = "202601010000-BCDEFG";
  const title = "Compare synthetic owner projection";
  const owner = path.join(root, ".agentplane/worktrees/registered");
  const parsed = {
    title,
    description: "Synthetic owner",
    priority: "med" as const,
    owner: "CODER",
    tags: ["code"],
    dependsOn: [],
    verify: [],
    allowDuplicate: false,
  };
  const create = (cwd: string) => runTaskNewParsed({ cwd, parsed, printTaskId: false });
  const initial = await create(root);
  const relative = path.join(".agentplane/tasks", initial.task_id);
  const snapshot = await readCreationSnapshot(ctx);
  git("worktree", "add", "-q", "-b", "task/" + initial.task_id + "/owner", owner);
  await writeConfig(owner, ctx.config);
  await mkdir(path.join(owner, ".agentplane/tasks"), { recursive: true });
  await rename(path.join(root, relative), path.join(owner, relative));
  git("config", "extensions.worktreeConfig", "true");
  git("-C", owner, "config", "--worktree", "agentplane.compactTaskHistory", "true");
  await expect(snapshot!.revalidate()).rejects.toThrow("source changed");
  for (const cwd of [root, owner]) await expect(create(cwd)).rejects.toThrow("exact duplicate");
  const file = path.join(owner, relative, "README.md");
  await expectReplacementRefused(ctx, file);
  const live = await readCreationSnapshot(ctx);
  expect(live?.tasks.map((t) => t.id)).toContain(initial.task_id);
  const raw = await readFile(file, "utf8");
  const invalid = raw.replace('status: "TODO"', 'status: "DONE"');
  expect(invalid).not.toBe(raw);
  await writeFile(file, invalid);
  const primaryTasks = path.join(root, ".agentplane/tasks");
  const before = await readdir(primaryTasks);
  await expect(
    runTaskNewParsed({
      cwd: root,
      parsed: { ...parsed, title: "Independent request" },
      printTaskId: false,
    }),
  ).rejects.toThrow("invalid registered task");
  expect(await readdir(primaryTasks)).toEqual(before);
  expect(await readFile(file, "utf8")).toBe(invalid);
  await writeFile(file, raw + "\n");
  await expect(live!.revalidate()).rejects.toThrow("source changed");
  await writeFile(file, raw);
  await mkdir(path.join(root, relative));
  await writeFile(path.join(root, relative, "README.md"), raw + "\n");
  await expect(readCreationSnapshot(ctx)).rejects.toThrow("conflicting registered source");
  await rm(path.join(root, relative), { recursive: true });
  await rename(file, file + ".held");
  await expect(readCreationSnapshot(ctx)).rejects.toThrow();
  await rename(file + ".held", file);
  await rename(owner, owner + ".held");
  await expect(readCreationSnapshot(ctx)).rejects.toThrow();
  await rename(owner + ".held", owner);
  const dependent = await runTaskNewParsed({
    cwd: root,
    parsed: { ...parsed, title: "Inspect satellite dependency", dependsOn: [initial.task_id] },
    printTaskId: false,
  });
  const primary = await ctx.taskBackend.getTask(dependent.task_id);
  expect(primary?.depends_on).toEqual([initial.task_id]);
  const linked = path.join(root, ".agentplane/worktrees/edges");
  git("worktree", "add", "-q", "-b", "task/" + id + "/edges", linked);
  const store = new LocalBackend({ dir: path.join(linked, ".agentplane/tasks") });
  const edge = makeTaskFixture({
    id,
    title: "Linked dependency",
    priority: "med",
    depends_on: [next],
  });
  await store.writeTask(edge);
  await ctx.taskBackend.writeTask(
    makeTaskFixture({ id: next, title: "Primary edge", priority: "med", depends_on: [id] }),
  );
  await expect(
    runTaskNewParsed({
      cwd: root,
      parsed: { ...parsed, title: "Independent check" },
      printTaskId: false,
    }),
  ).rejects.toThrow("cycle");
  const graph = await readCreationSnapshot(ctx);
  expect(() => checkCreationDependencies(graph!.tasks, new Set([next]), "NEW", [id])).toThrow(
    "unverified dependency",
  );
  expect(graph?.tasks.find((t) => t.id === id)?.depends_on).toEqual([next]);
}, 60_000);
