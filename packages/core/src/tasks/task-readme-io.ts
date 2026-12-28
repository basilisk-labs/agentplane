import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { atomicWriteFile, syncDirectory } from "../fs/atomic-write.js";
import { runProcess } from "../process/run-process.js";

import { parseTaskReadme, renderTaskReadme, type ParsedTaskReadme } from "./task-readme.js";

const TASK_README_LOCK_TIMEOUT_MS = 5000;
const TASK_README_LOCK_RETRY_MS = 25;
const TASK_README_LOCK_MAX_BYTES = 1024 * 1024;
const TASK_README_LOCK_RECOVERY_ATTEMPTS = 3;
const CURRENT_PROCESS_INSTANCE_ID = randomUUID();

type FileIdentity = {
  dev: bigint;
  ino: bigint;
};

type TaskReadmeLockRecord = {
  schema_version: 2;
  generation: string;
  process_instance_id: string;
  owner_process_domain_id: string | null;
  owner_pid: number;
  owner_command: string | null;
  owner_started_at: string | null;
  acquired_at: string;
};

type ObservedTaskReadmeLock = {
  identity: FileIdentity;
  record: TaskReadmeLockRecord;
};

type TaskReadmeLockLease = ObservedTaskReadmeLock & {
  lockPath: string;
};

export type TaskReadmeTransactionOptions = {
  /** Existing private directory on the lock filesystem, outside the watched task tree. */
  candidateDirectory?: string;
  timeoutMs?: number;
  retryMs?: number;
};

let currentProcessIdentity:
  | Promise<{
      command: string | null;
      process_domain_id: string | null;
      started_at: string | null;
    }>
  | undefined;

function identity(stat: BigIntStats): FileIdentity {
  return { dev: BigInt(stat.dev), ino: BigInt(stat.ino) };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function lockPathFor(readmePath: string): string {
  const taskDir = path.dirname(readmePath);
  return path.join(
    path.dirname(taskDir),
    `.${path.basename(taskDir)}.${path.basename(readmePath)}.lock`,
  );
}

function candidatePathFor(lockPath: string, generation: string): string {
  return `${lockPath}.candidate.${generation}`;
}

function recoveryMarkerPathFor(lockPath: string, generation: string): string {
  return `${lockPath}.recovery.${generation}.json`;
}

function recoveryCandidatePathFor(lockPath: string, generation: string): string {
  return `${lockPath}.recovery-candidate.${generation}`;
}

function recoveryTargetPathFor(lockPath: string, generation: string): string {
  return `${lockPath}.recovery.${generation}.target`;
}

function recoveryMarkerPrefixFor(lockPath: string): string {
  return `${path.basename(lockPath)}.recovery.`;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH" || code === "EINVAL") return false;
    if (code === "EPERM") return true;
    return true;
  }
}

async function observeProcessIdentity(
  pid: number,
): Promise<{ command: string | null; started_at: string | null } | null> {
  try {
    const { stdout } = await runProcess({
      command: "ps",
      args: ["-o", "lstart=,command=", "-p", String(pid)],
      env: { ...process.env, LANG: "C", LC_ALL: "C" },
      encoding: "utf8",
    });
    const line = String(stdout)
      .split("\n")
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    if (!line) return null;
    const match =
      /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/u.exec(line);
    const startedAtRaw = match?.[1]?.trim() ?? null;
    return {
      command: match?.[2]?.trim() ?? null,
      started_at:
        startedAtRaw && !Number.isNaN(Date.parse(startedAtRaw))
          ? new Date(startedAtRaw).toISOString()
          : null,
    };
  } catch (error) {
    if (!isProcessAlive(pid)) return null;
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    const exitCode = (error as { code?: number } | null)?.code;
    if (errno === "ESRCH" || exitCode === 1) return null;
    throw error;
  }
}

async function resolveCurrentProcessDomainId(): Promise<string | null> {
  let currentHostname: string;
  try {
    currentHostname = hostname().trim();
  } catch {
    return null;
  }
  if (!currentHostname) return null;
  if (process.platform !== "linux") return `${process.platform}:${currentHostname}`;
  try {
    const pidNamespaceLink = await readlink("/proc/self/ns/pid");
    const pidNamespace = pidNamespaceLink.trim();
    return pidNamespace ? `${process.platform}:${currentHostname}:${pidNamespace}` : null;
  } catch {
    return null;
  }
}

async function resolveCurrentProcessIdentity(): Promise<{
  command: string | null;
  process_domain_id: string | null;
  started_at: string | null;
}> {
  currentProcessIdentity ??= Promise.all([
    observeProcessIdentity(process.pid).catch(() => null),
    resolveCurrentProcessDomainId(),
  ]).then(([observed, processDomainId]) => ({
    command: observed?.command ?? null,
    process_domain_id: processDomainId,
    started_at: observed?.started_at ?? null,
  }));
  return await currentProcessIdentity;
}

function parseLockRecord(raw: string): TaskReadmeLockRecord | null {
  let parsed: Partial<TaskReadmeLockRecord>;
  try {
    parsed = JSON.parse(raw) as Partial<TaskReadmeLockRecord>;
  } catch {
    return null;
  }
  if (
    parsed.schema_version !== 2 ||
    typeof parsed.generation !== "string" ||
    parsed.generation.length === 0 ||
    typeof parsed.process_instance_id !== "string" ||
    parsed.process_instance_id.length === 0 ||
    (parsed.owner_process_domain_id !== null &&
      (typeof parsed.owner_process_domain_id !== "string" ||
        parsed.owner_process_domain_id.length === 0)) ||
    typeof parsed.owner_pid !== "number" ||
    !Number.isInteger(parsed.owner_pid) ||
    parsed.owner_pid <= 0 ||
    (parsed.owner_command !== null && typeof parsed.owner_command !== "string") ||
    (parsed.owner_started_at !== null && typeof parsed.owner_started_at !== "string") ||
    typeof parsed.acquired_at !== "string" ||
    !Number.isFinite(Date.parse(parsed.acquired_at))
  ) {
    return null;
  }
  return parsed as TaskReadmeLockRecord;
}

async function readObservedLock(lockPath: string): Promise<ObservedTaskReadmeLock | null> {
  try {
    const before = await lstat(lockPath, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size > BigInt(TASK_README_LOCK_MAX_BYTES)
    ) {
      return null;
    }
    const record = parseLockRecord(await readFile(lockPath, "utf8"));
    if (!record) return null;
    const after = await lstat(lockPath, { bigint: true });
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      !sameIdentity(identity(before), identity(after))
    ) {
      return null;
    }
    return { identity: identity(after), record };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  }
}

async function lockOwnerStatus(
  lock: ObservedTaskReadmeLock | null,
): Promise<"active" | "stale" | "unverified"> {
  if (!lock) return "unverified";
  if (
    lock.record.owner_pid === process.pid &&
    lock.record.process_instance_id === CURRENT_PROCESS_INSTANCE_ID
  ) {
    return "active";
  }
  const currentIdentity = await resolveCurrentProcessIdentity();
  const currentProcessDomainId = currentIdentity.process_domain_id;
  if (
    !currentProcessDomainId ||
    !lock.record.owner_process_domain_id ||
    lock.record.owner_process_domain_id !== currentProcessDomainId
  ) {
    return "unverified";
  }
  let observed: Awaited<ReturnType<typeof observeProcessIdentity>>;
  try {
    observed = await observeProcessIdentity(lock.record.owner_pid);
  } catch {
    return "unverified";
  }
  if (!observed) return isProcessAlive(lock.record.owner_pid) ? "unverified" : "stale";
  if (!lock.record.owner_command || !lock.record.owner_started_at) return "unverified";
  if (!observed.command || !observed.started_at) return "unverified";
  return observed.command === lock.record.owner_command &&
    observed.started_at === lock.record.owner_started_at
    ? "active"
    : "stale";
}

async function writeLockCandidate(
  candidatePath: string,
  record: TaskReadmeLockRecord,
): Promise<FileIdentity> {
  const handle = await open(
    candidatePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let complete = false;
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
    const candidateIdentity = identity(await handle.stat({ bigint: true }));
    complete = true;
    return candidateIdentity;
  } finally {
    await handle.close();
    if (!complete) await unlink(candidatePath).catch(() => null);
  }
}

async function publishRecoveryClaim(
  lockPath: string,
  generation: string,
  record: TaskReadmeLockRecord,
): Promise<string> {
  const candidatePath = recoveryCandidatePathFor(lockPath, generation);
  const markerPath = recoveryMarkerPathFor(lockPath, generation);
  await writeLockCandidate(candidatePath, record);
  try {
    await link(candidatePath, markerPath);
    await syncDirectory(path.dirname(lockPath));
  } finally {
    await unlinkRegularFile(candidatePath);
    await syncDirectory(path.dirname(lockPath));
  }
  return markerPath;
}

async function unlinkRegularFile(filePath: string): Promise<boolean> {
  try {
    const stats = await lstat(filePath, { bigint: true });
    if (!stats.isFile() || stats.isSymbolicLink()) return false;
    await unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    throw error;
  }
}

async function listRecoveryMarkerPaths(lockPath: string): Promise<string[]> {
  const directory = path.dirname(lockPath);
  const prefix = recoveryMarkerPrefixFor(lockPath);
  const names = await readdir(directory);
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    .toSorted()
    .map((name) => path.join(directory, name));
}

function recoveryGenerationFromMarker(lockPath: string, markerPath: string): string | null {
  const name = path.basename(markerPath);
  const prefix = recoveryMarkerPrefixFor(lockPath);
  if (!name.startsWith(prefix) || !name.endsWith(".json")) return null;
  const generation = name.slice(prefix.length, -".json".length);
  return generation.length > 0 ? generation : null;
}

async function cleanupRecoveryClaim(
  lockPath: string,
  markerPath: string,
  targetPath: string,
): Promise<void> {
  const targetChanged = await unlinkRegularFile(targetPath);
  const markerChanged = await unlinkRegularFile(markerPath);
  if (targetChanged || markerChanged) await syncDirectory(path.dirname(lockPath));
}

async function removeAbandonedRecoveryClaims(lockPath: string): Promise<void> {
  for (const markerPath of await listRecoveryMarkerPaths(lockPath)) {
    const generation = recoveryGenerationFromMarker(lockPath, markerPath);
    if (!generation) continue;
    const marker = await readObservedLock(markerPath);
    if ((await lockOwnerStatus(marker)) !== "stale") continue;
    await cleanupRecoveryClaim(lockPath, markerPath, recoveryTargetPathFor(lockPath, generation));
  }
}

async function waitForRecoveryClaimsToClear(
  lockPath: string,
  timeoutMs: number,
  retryMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await removeAbandonedRecoveryClaims(lockPath);
    const markers = await listRecoveryMarkerPaths(lockPath);
    if (markers.length === 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(retryMs);
  }
}

async function tryRecoverStaleLock(
  lockPath: string,
  owner: Omit<TaskReadmeLockRecord, "generation" | "acquired_at">,
): Promise<boolean> {
  const generation = randomUUID();
  const targetPath = recoveryTargetPathFor(lockPath, generation);
  const markerPath = await publishRecoveryClaim(lockPath, generation, {
    ...owner,
    generation,
    acquired_at: new Date().toISOString(),
  });
  try {
    await removeAbandonedRecoveryClaims(lockPath);
    const markers = await listRecoveryMarkerPaths(lockPath);
    if (markers[0] !== markerPath) return false;
    try {
      await link(lockPath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return true;
      throw error;
    }
    const target = await readObservedLock(targetPath);
    if ((await lockOwnerStatus(target)) !== "stale") return false;
    const current = await readObservedLock(lockPath);
    if (!target || !current || !sameIdentity(target.identity, current.identity)) return true;
    if ((await lockOwnerStatus(await readObservedLock(targetPath))) !== "stale") return false;
    try {
      await unlink(lockPath);
      await syncDirectory(path.dirname(lockPath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    }
    return true;
  } finally {
    await cleanupRecoveryClaim(lockPath, markerPath, targetPath);
  }
}

async function acquireTaskReadmeLock(
  readmePath: string,
  options: TaskReadmeTransactionOptions,
): Promise<TaskReadmeLockLease> {
  const lockPath = lockPathFor(readmePath);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const generation = randomUUID();
  const owner = await resolveCurrentProcessIdentity();
  const record: TaskReadmeLockRecord = {
    schema_version: 2,
    generation,
    process_instance_id: CURRENT_PROCESS_INSTANCE_ID,
    owner_process_domain_id: owner.process_domain_id,
    owner_pid: process.pid,
    owner_command: owner.command,
    owner_started_at: owner.started_at,
    acquired_at: new Date().toISOString(),
  };
  // Only the unpublished inode moves. All clients still contend on the original hard link.
  const candidateDirectory = options.candidateDirectory ?? path.dirname(lockPath);
  const originalPath = candidatePathFor(
    path.join(candidateDirectory, path.basename(lockPath)),
    generation,
  );
  let candidateIdentity = await writeLockCandidate(originalPath, record);
  let candidatePath = originalPath;
  let staging: string | undefined;
  const timeoutMs = options.timeoutMs ?? TASK_README_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? TASK_README_LOCK_RETRY_MS;
  let deadline = performance.now() + timeoutMs;
  const remaining = () =>
    options.candidateDirectory ? Math.max(0, deadline - performance.now()) : timeoutMs;
  let recoveryAttempts = 0;
  let lease: TaskReadmeLockLease | undefined;
  const failures: unknown[] = [];

  try {
    await removeAbandonedRecoveryClaims(lockPath);
    while (!options.candidateDirectory || remaining() > 0) {
      let linking = true;
      try {
        await link(candidatePath, lockPath);
        linking = false;
        try {
          await syncDirectory(path.dirname(lockPath));
        } catch (error) {
          // The link is visible. Roll back only if release still sees our generation and inode.
          lease = { lockPath, record, identity: candidateIdentity };
          throw error;
        }
        if (!(await waitForRecoveryClaimsToClear(lockPath, remaining(), retryMs))) {
          const published = await readObservedLock(lockPath);
          if (published?.record.generation === generation) {
            await unlink(lockPath);
            await syncDirectory(path.dirname(lockPath));
          }
          throw new Error(`Timed out waiting for task README lock recovery: ${lockPath}`);
        }
        const observed = await readObservedLock(lockPath);
        if (observed?.record.generation !== generation) {
          if (!options.candidateDirectory) deadline = performance.now() + timeoutMs;
          continue;
        }
        if (
          !sameIdentity(observed.identity, identity(await lstat(candidatePath, { bigint: true })))
        ) {
          throw new Error(`Task README lock publication could not be verified: ${lockPath}`);
        }
        lease = { ...observed, lockPath };
        break;
      } catch (error) {
        if (!linking) throw error;
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "EXDEV" && options.candidateDirectory && !staging) {
          // A separate Git volume cannot publish here. Keep the waiter outside the watched root.
          const watched = path.resolve(path.dirname(lockPath));
          const parent = path.dirname(watched);
          if (watched === parent || (await realpath(watched)) !== watched) throw error;
          const directory = await lstat(parent);
          const tasks = await lstat(watched);
          if (!directory.isDirectory() || !tasks.isDirectory() || directory.dev !== tasks.dev)
            throw error;
          staging = await mkdtemp(path.join(parent, ".task-create-"));
          const local = path.join(staging, path.basename(originalPath));
          candidateIdentity = await writeLockCandidate(local, record);
          candidatePath = local;
          continue;
        }
        if (code !== "EEXIST") throw error;
      }

      const observed = await readObservedLock(lockPath);
      const ownerStatus = await lockOwnerStatus(observed);
      if (ownerStatus === "stale" && recoveryAttempts < TASK_README_LOCK_RECOVERY_ATTEMPTS) {
        recoveryAttempts += 1;
        const recovered = await tryRecoverStaleLock(lockPath, {
          schema_version: 2,
          process_instance_id: CURRENT_PROCESS_INSTANCE_ID,
          owner_process_domain_id: owner.process_domain_id,
          owner_pid: process.pid,
          owner_command: owner.command,
          owner_started_at: owner.started_at,
        });
        if (recovered || (await waitForRecoveryClaimsToClear(lockPath, remaining(), retryMs))) {
          if (!options.candidateDirectory) deadline = performance.now() + timeoutMs;
          continue;
        }
      }
      if (performance.now() >= deadline) break;
      await sleep(retryMs);
    }
    if (!lease) {
      const status = await lockOwnerStatus(await readObservedLock(lockPath));
      throw new Error(
        `Timed out waiting for task README lock: ${lockPath} ` +
          `(owner_status=${status}; unverifiable locks are retained fail-closed)`,
      );
    }
  } catch (error) {
    failures.push(error);
  }

  // Ownership transfers to the caller only after candidate cleanup succeeds.
  try {
    if (candidatePath !== originalPath) await unlink(candidatePath);
    if (staging) await rmdir(staging);
  } catch (error) {
    failures.push(error);
  }
  const remember = (error: unknown) => failures.push(error);
  await unlink(originalPath).catch(remember);
  await syncDirectory(candidateDirectory).catch(remember);
  if (lease) {
    if (failures.length === 0) return lease;
    await releaseTaskReadmeLock(lease).catch(remember);
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(
    failures,
    `Task README lock acquisition and cleanup failed: ${lockPath}`,
  );
}

async function releaseTaskReadmeLock(lease: TaskReadmeLockLease): Promise<void> {
  const observed = await readObservedLock(lease.lockPath);
  const ownsLock =
    observed?.record.generation === lease.record.generation &&
    sameIdentity(observed.identity, lease.identity);
  if (!ownsLock) {
    throw new Error(`Task README lock ownership changed before release: ${lease.lockPath}`);
  }
  await unlink(lease.lockPath);
  await syncDirectory(path.dirname(lease.lockPath));
}

export async function withTaskReadmeTransaction<T>(
  readmePath: string,
  operation: () => Promise<T> | T,
  options: TaskReadmeTransactionOptions = {},
): Promise<T> {
  const lease = await acquireTaskReadmeLock(readmePath, options);
  let result: T;
  try {
    result = await operation();
  } catch (operationError) {
    try {
      await releaseTaskReadmeLock(lease);
    } catch (releaseError) {
      throw new AggregateError(
        [operationError, releaseError],
        `Task README operation and lock release both failed: ${readmePath}`,
      );
    }
    throw operationError;
  }
  await releaseTaskReadmeLock(lease);
  return result;
}

export async function readTaskReadme(readmePath: string): Promise<ParsedTaskReadme> {
  const text = await readFile(readmePath, "utf8");
  return parseTaskReadme(text);
}

export async function updateTaskReadmeAtomic(
  readmePath: string,
  updater: (
    parsed: ParsedTaskReadme,
  ) =>
    | { frontmatter: Record<string, unknown>; body: string }
    | Promise<{ frontmatter: Record<string, unknown>; body: string }>,
): Promise<void> {
  await withTaskReadmeTransaction(readmePath, async () => {
    const text = await readFile(readmePath, "utf8");
    const parsed = parseTaskReadme(text);
    const next = await updater(parsed);
    const currentRevision =
      typeof parsed.frontmatter.revision === "number" &&
      Number.isInteger(parsed.frontmatter.revision) &&
      parsed.frontmatter.revision > 0
        ? parsed.frontmatter.revision
        : 1;
    const candidate = {
      ...next.frontmatter,
      revision: currentRevision,
    };
    let rendered = renderTaskReadme(candidate, next.body);
    rendered = rendered.endsWith("\n") ? rendered : `${rendered}\n`;
    if (rendered === text) return;
    rendered = renderTaskReadme({ ...candidate, revision: currentRevision + 1 }, next.body);
    await atomicWriteFile(readmePath, rendered.endsWith("\n") ? rendered : `${rendered}\n`);
  });
}
