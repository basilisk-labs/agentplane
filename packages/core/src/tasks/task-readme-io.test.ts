import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import type * as NodeFsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import * as atomic from "../fs/atomic-write.js";
import { setMarkdownSection } from "./task-doc.js";
import { updateTaskReadmeAtomic, withTaskReadmeTransaction } from "./task-readme-io.js";
import { parseTaskReadme } from "./task-readme.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFsPromises>();
  return { ...fs, link: vi.fn(fs.link), unlink: vi.fn(fs.unlink), rmdir: vi.fn(fs.rmdir) };
});

const BASE = `---
id: "202601010101-ABCDE"
title: "Example task title"
status: "TODO"
priority: "med"
owner: "CODER"
depends_on: []
tags: []
doc_version: 2
doc_updated_at: "2026-01-27T00:00:00Z"
doc_updated_by: "agentplane"
description: "x"
---

## Summary
`;

async function currentProcessDomainId(): Promise<string | null> {
  const currentHostname = os.hostname().trim();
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

async function crashedLockRecord(
  generation: string,
  ownerProcessDomainId?: string | null,
  ownerCommand = "missing",
): Promise<string> {
  const resolvedProcessDomainId =
    ownerProcessDomainId === undefined ? await currentProcessDomainId() : ownerProcessDomainId;
  return `${JSON.stringify({
    schema_version: 2,
    generation,
    process_instance_id: "crashed-owner",
    owner_process_domain_id: resolvedProcessDomainId,
    owner_pid: 2_147_483_647,
    owner_command: ownerCommand,
    owner_started_at: "2026-01-01T00:00:00.000Z",
    acquired_at: "2026-01-01T00:00:00.000Z",
  })}\n`;
}

describe("updateTaskReadmeAtomic", () => {
  it("updates frontmatter+body and preserves trailing newline", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-"));
    const readmePath = path.join(dir, "README.md");
    await writeFile(readmePath, BASE, "utf8");

    await updateTaskReadmeAtomic(readmePath, ({ frontmatter, body }) => ({
      frontmatter: { ...frontmatter, title: "Updated" },
      body: `${body}\n## Notes\n\nHello\n`,
    }));

    const next = await readFile(readmePath, "utf8");
    expect(next).toContain('title: "Updated"');
    expect(next).toContain("## Notes");
    expect(next.endsWith("\n")).toBe(true);
  });

  it("serializes concurrent updates so neither section change is lost", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-"));
    const readmePath = path.join(dir, "README.md");
    await writeFile(readmePath, `${BASE}\n## Notes\n\nOriginal note\n`, "utf8");

    await Promise.all([
      updateTaskReadmeAtomic(readmePath, async ({ frontmatter, body }) => {
        await new Promise((resolve) => setTimeout(resolve, 75));
        return {
          frontmatter,
          body: setMarkdownSection(body, "Summary", "Updated summary"),
        };
      }),
      updateTaskReadmeAtomic(readmePath, ({ frontmatter, body }) => ({
        frontmatter,
        body: setMarkdownSection(body, "Notes", "Updated notes"),
      })),
    ]);

    const next = await readFile(readmePath, "utf8");
    expect(next).toContain("Updated summary");
    expect(next).toContain("Updated notes");
    expect(parseTaskReadme(next).frontmatter.revision).toBe(3);
  });

  it.each([false, true])(
    "preserves the watched directory and create lease on timeout (EXDEV=%s)",
    async (crossDevice) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agentplane-core-create-")));
      const tasks = path.join(root, "tasks");
      const readme = path.join(tasks, ".task-create", "README.md");
      const lock = path.join(tasks, "..task-create.README.md.lock");
      const candidateDirectory = path.join(root, ".git");
      try {
        await mkdir(candidateDirectory);
        // A holder using the original options and a staged waiter share one canonical lock.
        await withTaskReadmeTransaction(readme, async () => {
          const before = await lstat(tasks, { bigint: true });
          const lease = await readFile(lock, "utf8");
          if (crossDevice)
            vi.mocked(link).mockRejectedValueOnce(
              Object.assign(new Error("cross device"), { code: "EXDEV" }),
            );
          const waiter = vi.fn(() => null);
          await expect(
            withTaskReadmeTransaction(readme, waiter, {
              candidateDirectory,
              timeoutMs: 40,
              retryMs: 5,
            }),
          ).rejects.toThrow("owner_status=active");
          expect(waiter).not.toHaveBeenCalled();
          expect(await readdir(tasks)).toEqual([path.basename(lock)]);
          const after = await lstat(tasks, { bigint: true });
          expect(after.ctimeNs).toBe(before.ctimeNs);
          expect(after.mtimeNs).toBe(before.mtimeNs);
          expect(await readFile(lock, "utf8")).toBe(lease);
          expect(await readdir(candidateDirectory)).toEqual([]);
        });
        const publish = vi.mocked(link).mockClear();
        if (crossDevice)
          publish.mockRejectedValueOnce(
            Object.assign(new Error("cross device"), { code: "EXDEV" }),
          );
        await withTaskReadmeTransaction(
          readme,
          async () => {
            expect(await readdir(tasks)).toEqual([path.basename(lock)]);
          },
          { candidateDirectory },
        );
        expect(publish).toHaveBeenCalledTimes(crossDevice ? 2 : 1);
        expect(await readdir(tasks)).toEqual([]);
        expect(await readdir(candidateDirectory)).toEqual([]);
        const entries = await readdir(root);
        expect(entries.toSorted()).toEqual([".git", "tasks"]);
        const denied = Object.assign(new Error("denied"), { code: "EACCES" });
        publish.mockClear();
        if (crossDevice)
          publish.mockRejectedValueOnce(
            Object.assign(new Error("cross device"), { code: "EXDEV" }),
          );
        publish.mockRejectedValueOnce(denied);
        await expect(
          withTaskReadmeTransaction(readme, () => null, { candidateDirectory }),
        ).rejects.toBe(denied);
        expect(publish).toHaveBeenCalledTimes(crossDevice ? 2 : 1);
        const afterError = await readdir(root);
        expect(afterError.toSorted()).toEqual(entries.toSorted());
        expect(await readdir(candidateDirectory)).toEqual([]);
        expect(await readdir(tasks)).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["unlink", "rmdir", "original", "replacement", "release"])(
    "stops before the operation when create candidate cleanup fails (%s)",
    async (fault) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agentplane-cleanup-")));
      const tasks = path.join(root, "tasks");
      const readme = path.join(tasks, ".task-create", "README.md");
      const lock = path.join(tasks, "..task-create.README.md.lock");
      const options = { candidateDirectory: path.join(root, ".git"), timeoutMs: 300, retryMs: 5 };
      const cleanup = Object.assign(new Error("cleanup failed"), { code: "EIO" });
      const release = Object.assign(new Error("release failed"), { code: "EIO" });
      const operation = vi.fn();
      try {
        await mkdir(options.candidateDirectory);
        if (fault !== "original")
          vi.mocked(link).mockRejectedValueOnce(
            Object.assign(new Error("cross device"), { code: "EXDEV" }),
          );
        if (fault === "unlink" || fault === "original") {
          vi.mocked(unlink).mockRejectedValueOnce(cleanup);
        } else {
          vi.mocked(rmdir).mockImplementationOnce(async () => {
            if (fault === "replacement") {
              // Same generation, different inode. The old lease must not remove it.
              await copyFile(lock, lock + ".next");
              await rename(lock + ".next", lock);
            }
            throw cleanup;
          });
        }
        if (fault === "release") {
          const fs = await vi.importActual<typeof NodeFsPromises>("node:fs/promises");
          vi.mocked(unlink).mockImplementation(async (file) => {
            if (file === lock) throw release;
            await fs.unlink(file);
          });
        }
        const attempt = withTaskReadmeTransaction(readme, operation, options);
        if (fault === "replacement" || fault === "release") {
          const failure: unknown = await attempt.catch((error: unknown) => error);
          if (!(failure instanceof AggregateError))
            throw new Error("Expected both cleanup and release errors");
          expect(failure.errors).toHaveLength(2);
          expect(failure.errors[0]).toBe(cleanup);
          if (fault === "release") expect(failure.errors[1]).toBe(release);
          else
            expect(failure.errors[1]).toHaveProperty(
              "message",
              `Task README lock ownership changed before release: ${lock}`,
            );
          expect(await readdir(tasks)).toEqual([path.basename(lock)]);
        } else {
          await expect(attempt).rejects.toBe(cleanup);
          expect(await readdir(tasks)).toEqual([]);
          await expect(
            withTaskReadmeTransaction(readme, () => "reacquired", options),
          ).resolves.toBe("reacquired");
        }
        expect(operation).not.toHaveBeenCalled();
      } finally {
        vi.mocked(unlink).mockReset();
        vi.mocked(rmdir).mockReset();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["normal", "EXDEV", "inode", "generation", "release", "sync"])(
    "rolls back only its own lock on publication sync failure (%s)",
    async (fault) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agentplane-publish-")));
      const tasks = path.join(root, "tasks");
      const readme = path.join(tasks, ".task-create", "README.md");
      const lock = path.join(tasks, "..task-create.README.md.lock");
      const options = { candidateDirectory: path.join(root, ".git"), timeoutMs: 300, retryMs: 5 };
      const publish = Object.assign(new Error("publication sync"), { code: "EIO" });
      const rollback = Object.assign(new Error("rollback"), { code: "EIO" });
      const operation = vi.fn();
      try {
        await mkdir(options.candidateDirectory);
        if (fault === "EXDEV")
          vi.mocked(link).mockRejectedValueOnce(
            Object.assign(new Error("cross device"), { code: "EXDEV" }),
          );
        const fs = await vi.importActual<typeof NodeFsPromises>("node:fs/promises");
        const sync = vi.spyOn(atomic, "syncDirectory");
        let published = false;
        let replacement: bigint | undefined;
        let synced = 0;
        sync.mockImplementation(async (dir) => {
          if (dir !== tasks) return true;
          if (published) {
            synced++;
            if (fault === "sync") throw rollback;
            return true;
          }
          published = true;
          if (fault === "inode") {
            await copyFile(lock, lock + ".other");
            await rename(lock + ".other", lock);
          } else if (fault === "generation") {
            const record = JSON.parse(await readFile(lock, "utf8")) as Record<string, unknown>;
            await writeFile(lock, JSON.stringify({ ...record, generation: "other" }));
          }
          const publishedLock = await lstat(lock, { bigint: true });
          replacement = publishedLock.ino;
          throw publish;
        });
        const remove = vi.mocked(unlink).mockClear();
        if (fault === "release")
          remove.mockImplementation(async (file) => {
            if (file === lock) throw rollback;
            await fs.unlink(file);
          });

        const error: unknown = await withTaskReadmeTransaction(readme, operation, options).catch(
          (cause: unknown) => cause,
        );
        expect(operation).not.toHaveBeenCalled();
        expect(await readdir(options.candidateDirectory)).toEqual([]);
        const entries = await readdir(root);
        expect(entries.toSorted()).toEqual([".git", "tasks"]);
        const foreign = fault === "inode" || fault === "generation";
        if (foreign || fault === "release" || fault === "sync") {
          if (!(error instanceof AggregateError)) throw new Error("Missing rollback failure");
          expect(error.errors).toHaveLength(2);
          expect(error.errors[0]).toBe(publish);
          if (foreign)
            expect(error.errors[1]).toHaveProperty(
              "message",
              `Task README lock ownership changed before release: ${lock}`,
            );
          else expect(error.errors[1]).toBe(rollback);
        } else expect(error).toBe(publish);
        if (foreign) expect(remove).not.toHaveBeenCalledWith(lock);
        if (foreign || fault === "release") {
          const retained = await lstat(lock, { bigint: true });
          expect(retained.ino).toBe(replacement);
          expect(synced).toBe(0);
        } else {
          expect(synced).toBe(1);
          expect(await readdir(tasks)).toEqual([]);
          sync.mockRestore();
          await expect(withTaskReadmeTransaction(readme, () => "ok", options)).resolves.toBe("ok");
          expect(await readdir(tasks)).toEqual([]);
        }
      } finally {
        vi.restoreAllMocks();
        vi.mocked(unlink).mockReset();
        vi.mocked(link).mockReset();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("recovers a lock whose exact owning process is no longer alive", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const taskDir = path.join(root, "202601010101-ABCDE");
    const readmePath = path.join(taskDir, "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    await writeFile(lockPath, await crashedLockRecord("crashed-owner"), "utf8");

    try {
      let called = false;
      await withTaskReadmeTransaction(
        readmePath,
        () => {
          called = true;
        },
        { timeoutMs: 20, retryMs: 1 },
      );
      expect(called).toBe(true);
      await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const entries = await readdir(root);
      expect(entries.filter((name) => name.includes(".recovery"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers a large lock record produced by a long owner command", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const taskDir = path.join(root, "202601010101-ABCDE");
    const readmePath = path.join(taskDir, "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    await writeFile(
      lockPath,
      await crashedLockRecord(
        "crashed-long-command",
        undefined,
        `agentplane ${"x".repeat(32 * 1024)}`,
      ),
      "utf8",
    );

    try {
      let called = false;
      await withTaskReadmeTransaction(
        readmePath,
        () => {
          called = true;
        },
        { timeoutMs: 20, retryMs: 1 },
      );
      expect(called).toBe(true);
      await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains a lock record above the bounded read limit fail-closed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const readmePath = path.join(root, "202601010101-ABCDE", "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    const lockRecord = await crashedLockRecord(
      "oversized-command",
      undefined,
      `agentplane ${"x".repeat(1024 * 1024)}`,
    );
    await writeFile(lockPath, lockRecord, "utf8");

    try {
      await expect(
        withTaskReadmeTransaction(readmePath, () => null, { timeoutMs: 20, retryMs: 1 }),
      ).rejects.toThrow(/owner_status=unverified; unverifiable locks are retained fail-closed/u);
      expect(await readFile(lockPath, "utf8")).toBe(lockRecord);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains an unverifiable lock fail-closed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const readmePath = path.join(root, "202601010101-ABCDE", "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    await writeFile(lockPath, "not a lock record\n", "utf8");

    try {
      await expect(
        withTaskReadmeTransaction(readmePath, () => null, { timeoutMs: 20, retryMs: 1 }),
      ).rejects.toThrow(/owner_status=unverified; unverifiable locks are retained fail-closed/u);
      expect(await readFile(lockPath, "utf8")).toBe("not a lock record\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not reclaim a stale-looking lock from another process domain", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const readmePath = path.join(root, "202601010101-ABCDE", "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    const lockRecord = await crashedLockRecord(
      "foreign-owner",
      `${process.platform}:another-host:another-pid-namespace`,
    );
    await writeFile(lockPath, lockRecord, "utf8");

    try {
      await expect(
        withTaskReadmeTransaction(readmePath, () => null, { timeoutMs: 20, retryMs: 1 }),
      ).rejects.toThrow(/owner_status=unverified; unverifiable locks are retained fail-closed/u);
      expect(await readFile(lockPath, "utf8")).toBe(lockRecord);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes concurrent recoverers without overlapping transactions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-core-lock-"));
    const readmePath = path.join(root, "202601010101-ABCDE", "README.md");
    const lockPath = path.join(root, ".202601010101-ABCDE.README.md.lock");
    await writeFile(lockPath, await crashedLockRecord("crashed-owner"), "utf8");
    let active = 0;
    let maximumActive = 0;
    const operation = async (): Promise<void> => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
    };

    try {
      await Promise.all([
        withTaskReadmeTransaction(readmePath, operation, { retryMs: 1 }),
        withTaskReadmeTransaction(readmePath, operation, { retryMs: 1 }),
      ]);
      expect(maximumActive).toBe(1);
      const entries = await readdir(root);
      expect(entries.filter((name) => name.includes(".lock"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
