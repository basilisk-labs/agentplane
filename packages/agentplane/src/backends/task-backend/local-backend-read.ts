import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { TaskRecord } from "@agentplaneorg/core/tasks";
import { parseTaskReadme, taskReadmePath } from "@agentplaneorg/core/tasks";
import {
  validateTaskReadmeFrontmatter,
  withTaskReadmeFrontmatterDefaults,
} from "@agentplaneorg/core/schemas";

import {
  readContainedStableTextNoFollow,
  readContainedStableTextWithIdentityNoFollow,
  type ContainedPathChainIdentity,
} from "../../shared/contained-stable-file.js";
import { isRecord } from "../../shared/guards.js";
import type { StableFileIdentity } from "../../shared/stable-file.js";
import {
  buildTaskIndexEntry,
  loadTaskIndex,
  resolveTaskIndexPath,
  saveTaskIndex,
  taskReadmeFingerprintEquals,
  type TaskIndexEntry,
  type TaskIndexReadmeFingerprint,
  type TaskIndexReadmeFingerprintEntry,
} from "../task-index.js";

import {
  readFreshSqliteTaskProjection,
  writeSqliteTaskProjection,
} from "./local-task-sqlite-cache.js";
import {
  mapLimit,
  taskRecordToData,
  validateTaskId,
  type TaskData,
  type TaskSummary,
} from "./shared.js";
import { type LocalBackendContext } from "./local-backend-state.js";

const TASK_README_MAX_BYTES = 256 * 1024 * 1024;

async function readLocalTaskReadme(
  context: Pick<LocalBackendContext, "root">,
  readmePath: string,
  label: string,
  expectedIdentity?: StableFileIdentity,
) {
  return await readContainedStableTextWithIdentityNoFollow({
    repository_root: context.root,
    file_path: readmePath,
    label,
    max_bytes: TASK_README_MAX_BYTES,
    expected_identity: expectedIdentity,
  });
}

function resolveTaskFrontmatterId(
  frontmatter: Record<string, unknown>,
  fallbackTaskId: string,
): string {
  return typeof frontmatter.id === "string" && frontmatter.id.trim().length > 0
    ? frontmatter.id
    : fallbackTaskId;
}

function taskDataFromParsedReadme(opts: {
  taskId: string;
  readmePath: string;
  frontmatter: Record<string, unknown>;
  body: string;
}): TaskData {
  const frontmatter = validateTaskReadmeFrontmatter(
    withTaskReadmeFrontmatterDefaults({
      ...opts.frontmatter,
      id: resolveTaskFrontmatterId(opts.frontmatter, opts.taskId),
    }),
  );
  return taskRecordToData({
    id: opts.taskId,
    frontmatter: frontmatter as unknown as TaskRecord["frontmatter"],
    body: opts.body,
    readmePath: opts.readmePath,
  });
}

async function readRequiredTask(context: LocalBackendContext, taskId: string): Promise<TaskData> {
  const readmePath = taskReadmePath(context.root, taskId);
  const { contents: text } = await readLocalTaskReadme(
    context,
    readmePath,
    `task README ${taskId}`,
  );
  const parsed = parseTaskReadme(text);
  return taskDataFromParsedReadme({
    taskId,
    readmePath,
    frontmatter: parsed.frontmatter,
    body: parsed.body,
  });
}

function sortedCachedProjection(
  cachedIndex: { byId: Record<string, TaskIndexEntry> },
  statuses?: ReadonlySet<string>,
): TaskSummary[] {
  return Object.values(cachedIndex.byId)
    .map((entry) => entry.task)
    .filter((task) => !statuses || statuses.has(String(task.status).trim().toUpperCase()))
    .toSorted((a, b) => a.id.localeCompare(b.id));
}

function normalizeProjectionStatusFilter(statuses?: readonly string[]): Set<string> | undefined {
  const normalized = new Set(
    (statuses ?? [])
      .map((status) => status.trim().toUpperCase())
      .filter((status) => status.length > 0),
  );
  return normalized.size > 0 ? normalized : undefined;
}

type ReadmeStatEntry = {
  dirName: string;
  readmePath: string;
  mtimeMs: number;
  size: number;
  identity: {
    dev: bigint;
    ino: bigint;
  };
};

function buildReadmeStatEntry(opts: {
  dirName: string;
  readmePath: string;
  mtimeMs: bigint;
  mtimeNs: bigint;
  size: bigint;
  dev: bigint;
  ino: bigint;
}): ReadmeStatEntry {
  return {
    dirName: opts.dirName,
    readmePath: opts.readmePath,
    mtimeMs: Number(opts.mtimeMs) + Number(opts.mtimeNs % 1_000_000n) / 1_000_000,
    size: Number(opts.size),
    identity: {
      dev: opts.dev,
      ino: opts.ino,
    },
  };
}

function buildReadmeFingerprint(entries: ReadmeStatEntry[]): TaskIndexReadmeFingerprint {
  return {
    entries: entries.map((entry): TaskIndexReadmeFingerprintEntry => ({
      path: entry.readmePath,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
    })),
  };
}

function readFreshCachedProjection(opts: {
  cachedIndex: Awaited<ReturnType<typeof loadTaskIndex>>;
  fingerprint: TaskIndexReadmeFingerprint;
  hasMissingReadmes: boolean;
  statuses?: ReadonlySet<string>;
}): TaskSummary[] | null {
  if (!opts.cachedIndex) return null;
  if (opts.hasMissingReadmes) return null;
  if (!taskReadmeFingerprintEquals(opts.cachedIndex.readmes, opts.fingerprint)) return null;
  return sortedCachedProjection(opts.cachedIndex, opts.statuses);
}

async function isIgnorableMissingReadmeTaskDir(root: string, dirName: string): Promise<boolean> {
  try {
    const entries = await readdir(path.join(root, dirName), { withFileTypes: true });
    if (entries.length === 0) return true;
    if (entries.length !== 1 || !entries[0]?.isDirectory()) return false;
    if (entries[0].name === "handoff") return true;
    if (entries[0].name !== "quality") return false;

    // Shared result schemas can survive their task document in a checkout. Only recognize
    // this exact object-store shape; a damaged task or other quality evidence still warns.
    let directory = path.join(root, dirName, "quality");
    for (const component of ["objects", "sha256"]) {
      let children = await readdir(directory, { withFileTypes: true });
      if (component === "sha256") {
        const staging = children.find((entry) => entry.name === ".staging");
        if (staging) {
          // The native object writer retains its empty staging directory after publication.
          if (!staging.isDirectory()) return false;
          const stagedObjects = await readdir(path.join(directory, ".staging"));
          if (stagedObjects.length > 0) return false;
          children = children.filter((entry) => entry !== staging);
        }
      }
      if (children.length !== 1 || !children[0]?.isDirectory() || children[0].name !== component)
        return false;
      directory = path.join(directory, component);
    }
    const objects = await readdir(directory, { withFileTypes: true });
    if (objects.length === 0) return false;
    for (const object of objects) {
      if (!object.isFile() || !/^[a-f0-9]{64}\.json$/u.test(object.name)) return false;
      const contents = await readContainedStableTextNoFollow({
        repository_root: root,
        file_path: path.join(directory, object.name),
        label: "orphan result schema object",
        max_bytes: 1024 * 1024,
      });
      if (createHash("sha256").update(contents).digest("hex") !== object.name.slice(0, -5))
        return false;
      const schema: unknown = JSON.parse(contents);
      if (
        !isRecord(schema) ||
        (schema.$id !== "https://agentplane.org/schemas/agent-semantic-result.schema.json" &&
          schema.$id !== "https://agentplane.org/schemas/agent-semantic-payload.schema.json") ||
        typeof schema.$schema !== "string"
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function listLocalTasks(
  context: LocalBackendContext,
  mode: "full" | "projection",
  opts: {
    writeIndex?: boolean;
    writeProjection?: boolean;
    readProjectionCache?: boolean;
    strictRoot?: boolean;
    observeSource?: (id: string, bytes: Buffer, identity: ContainedPathChainIdentity) => void;
    status?: readonly string[];
  } = {},
): Promise<TaskData[] | TaskSummary[]> {
  const projectionOnly = mode === "projection";
  const writeIndex = opts.writeIndex ?? true;
  const projectionStatuses = normalizeProjectionStatusFilter(opts.status);
  if (projectionOnly && opts.readProjectionCache !== false) {
    const sqliteProjection = await readFreshSqliteTaskProjection({
      tasksDir: context.root,
      status: opts.status,
    });
    if (sqliteProjection) {
      context.setLastListWarnings?.([]);
      return sqliteProjection;
    }
  }

  const tasks: (TaskData | TaskSummary)[] = [];
  const warnings: string[] = [];
  const entries = opts.strictRoot
    ? await readdir(context.root, { withFileTypes: true })
    : await readdir(context.root, { withFileTypes: true }).catch(() => []);
  if (opts.observeSource && entries.some((e) => e.isSymbolicLink()))
    throw new Error("Ambiguous task directory");
  const dirs = entries
    .filter((entry) => entry.isDirectory() && entry.name !== ".cache")
    .map((entry) => entry.name)
    .toSorted();

  const readmeStats: ReadmeStatEntry[] = [];
  let hasMissingReadmes = false;
  for (const dirName of dirs) {
    const readmePath = path.join(context.root, dirName, "README.md");
    try {
      const stats = await lstat(readmePath, { bigint: true });
      if (!stats.isSymbolicLink() && stats.isFile()) {
        readmeStats.push(
          buildReadmeStatEntry({
            dirName,
            readmePath,
            mtimeMs: stats.mtimeMs,
            mtimeNs: stats.mtimeNs,
            size: stats.size,
            dev: stats.dev,
            ino: stats.ino,
          }),
        );
      } else if (!(await isIgnorableMissingReadmeTaskDir(context.root, dirName))) {
        hasMissingReadmes = true;
      }
    } catch {
      if (!(await isIgnorableMissingReadmeTaskDir(context.root, dirName))) hasMissingReadmes = true;
    }
  }
  const readmeStatsByDir = new Map(readmeStats.map((entry) => [entry.dirName, entry]));
  const readmeFingerprint = buildReadmeFingerprint(readmeStats);
  const indexPath = resolveTaskIndexPath(context.root);
  const cachedIndex = opts.observeSource ? null : await loadTaskIndex(indexPath);
  if (projectionOnly) {
    const cachedProjection = readFreshCachedProjection({
      cachedIndex,
      fingerprint: readmeFingerprint,
      hasMissingReadmes,
      statuses: projectionStatuses,
    });
    if (cachedProjection) {
      if (!projectionStatuses && opts.writeProjection !== false) {
        await writeSqliteTaskProjection({
          tasksDir: context.root,
          tasks: cachedProjection,
          fingerprintEntries: readmeFingerprint.entries,
        });
      }
      context.setLastListWarnings?.([]);
      return cachedProjection;
    }
  }
  const cachedEntryByPath = new Map<string, TaskIndexEntry>();
  if (cachedIndex) {
    for (const [readmePath, taskId] of Object.entries(cachedIndex.byPath)) {
      const entry = cachedIndex.byId[taskId];
      if (entry) cachedEntryByPath.set(readmePath, entry);
    }
  }
  let indexDirty = cachedIndex === null;
  const nextById: Record<string, TaskIndexEntry> = {};
  const nextByPath: Record<string, string> = {};
  const seen = new Set<string>();

  type ListTaskResult = {
    output: TaskData | TaskSummary;
    index: TaskIndexEntry;
  };

  const results = await mapLimit<string, ListTaskResult | null>(dirs, 32, async (dirName) => {
    const readmePath = path.join(context.root, dirName, "README.md");
    const stats = readmeStatsByDir.get(dirName);
    if (!stats) {
      if (await isIgnorableMissingReadmeTaskDir(context.root, dirName)) return null;
      warnings.push(`skip:${dirName}: missing_or_unreadable_readme`);
      return null;
    }

    const cached = cachedEntryByPath.get(readmePath);
    if (projectionOnly && cached?.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return { output: cached.task, index: cached };
    }
    if (cached?.mtimeMs !== stats.mtimeMs) {
      indexDirty = true;
    }

    let source;
    try {
      source = await readLocalTaskReadme(
        context,
        readmePath,
        `task README ${dirName}`,
        stats.identity,
      );
    } catch {
      warnings.push(`skip:${dirName}: unreadable_readme`);
      return null;
    }

    const { contents: text, identity } = source;
    let parsed;
    try {
      parsed = parseTaskReadme(text);
    } catch {
      warnings.push(`skip:${dirName}: invalid_readme_frontmatter`);
      return null;
    }

    const frontmatter = parsed.frontmatter;
    if (!isRecord(frontmatter) || Object.keys(frontmatter).length === 0) {
      warnings.push(`skip:${dirName}: empty_or_invalid_frontmatter`);
      return null;
    }

    const taskId = resolveTaskFrontmatterId(frontmatter, dirName).trim();
    if (opts.observeSource && frontmatter.id !== dirName)
      throw new Error("Task directory identity mismatch");
    opts.observeSource?.(taskId, source.bytes, identity);
    let task;
    try {
      task = taskDataFromParsedReadme({
        taskId,
        readmePath,
        frontmatter,
        body: parsed.body,
      });
    } catch {
      warnings.push(`skip:${dirName}: invalid_readme_frontmatter`);
      return null;
    }

    const index = buildTaskIndexEntry(task, readmePath, stats.mtimeMs, stats.size);
    return {
      output: projectionOnly ? index.task : task,
      index,
    };
  });

  for (const result of results) {
    if (!result) continue;
    const taskId = result.index.task.id.trim();
    if (taskId) {
      validateTaskId(taskId);
      if (seen.has(taskId)) throw new Error(`Duplicate task id in local backend: ${taskId}`);
      seen.add(taskId);
    }
    tasks.push(result.output);
    if (taskId) {
      nextById[taskId] = result.index;
      nextByPath[result.index.readmePath] = taskId;
    }
  }

  if (cachedIndex && indexDirty === false) {
    const cachedPaths = Object.keys(cachedIndex.byPath);
    const nextPaths = Object.keys(nextByPath);
    if (cachedPaths.length === nextPaths.length) {
      for (const readmePath of nextPaths) {
        if (cachedIndex.byPath[readmePath] === nextByPath[readmePath]) continue;
        indexDirty = true;
        break;
      }
    } else {
      indexDirty = true;
    }
  }

  if (indexDirty && writeIndex) {
    try {
      await saveTaskIndex(indexPath, {
        schema_version: 2,
        readmes: readmeFingerprint,
        byId: nextById,
        byPath: nextByPath,
      });
    } catch {
      // Best-effort cache; ignore failures.
    }
  }

  if (warnings.length === 0 && opts.writeProjection !== false) {
    await writeSqliteTaskProjection({
      tasksDir: context.root,
      tasks: Object.values(nextById).map((entry) => entry.task),
      fingerprintEntries: readmeFingerprint.entries,
    });
  }

  context.setLastListWarnings?.(warnings);
  return projectionOnly && projectionStatuses
    ? tasks.filter((task) => projectionStatuses.has(String(task.status).trim().toUpperCase()))
    : tasks;
}

export async function getLocalTask(
  context: LocalBackendContext,
  taskId: string,
): Promise<TaskData | null> {
  const readmePath = taskReadmePath(context.root, taskId);
  let text = "";
  try {
    ({ contents: text } = await readLocalTaskReadme(context, readmePath, `task README ${taskId}`));
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT") return null;
    throw err;
  }
  const parsed = parseTaskReadme(text);
  return taskDataFromParsedReadme({
    taskId,
    readmePath,
    frontmatter: parsed.frontmatter,
    body: parsed.body,
  });
}

export async function getLocalTaskDoc(
  context: LocalBackendContext,
  taskId: string,
): Promise<string> {
  const task = await readRequiredTask(context, taskId);
  return task.doc ?? "";
}
