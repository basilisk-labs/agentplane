import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
  ghEnv: vi.fn((): NodeJS.ProcessEnv => ({ GH_CONFIG_DIR: "/gh-config" })),
  resolveGhCommand: vi.fn(() => ({
    command: "gh-wrapper",
    argsPrefix: ["--hostname", "github.example"],
  })),
  withGhTransportRetry: vi.fn(
    async (run: () => Promise<unknown>, _options: { label: string }): Promise<unknown> => run(),
  ),
}));

vi.mock("@agentplaneorg/core/process", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileAsync: mocks.execFileAsync,
}));

vi.mock("../../shared/gh-transport.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGhCommand: mocks.resolveGhCommand,
  withGhTransportRetry: mocks.withGhTransportRetry,
}));

vi.mock("./gh-api.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ghEnv: mocks.ghEnv,
}));

import {
  observeExistingGithubPrByBranch,
  observeExistingGithubPrByNumber,
  shouldPersistObservedGithubPrIdentity,
  tryCreateGithubPr,
  tryLookupExistingGithubPrByBranchPrefix,
} from "./sync-github.js";

function expectGithubApiTransport(endpoint: string): void {
  expect(mocks.resolveGhCommand).toHaveBeenCalledTimes(1);
  expect(mocks.ghEnv).toHaveBeenCalledTimes(1);
  expect(mocks.withGhTransportRetry).toHaveBeenCalledTimes(1);
  expect(mocks.withGhTransportRetry.mock.calls[0]?.[1]).toEqual({
    label: `running gh api ${endpoint}`,
  });
  expect(mocks.execFileAsync).toHaveBeenLastCalledWith(
    "gh-wrapper",
    ["--hostname", "github.example", "api", endpoint],
    {
      cwd: "/repo",
      env: { GH_CONFIG_DIR: "/gh-config" },
      maxBuffer: 10 * 1024 * 1024,
    },
  );
}

const reply = (value: unknown) => ({ stdout: JSON.stringify(value) });

describe("sync-github", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["author/repo", "upstream/repo", true],
    ["author/other", "upstream/repo", false],
    [null, "upstream/repo", false],
    ["author/repo", "upstream/other", false],
    ["author/repo", null, false],
  ] as const)(
    "checks fork %s into %s on every GitHub observation",
    async (source, target, valid) => {
      const opts = {
        gitRoot: "/repo",
        branch: "task/T-1/work",
        baseBranch: "main",
        identity: {
          provider: "github" as const,
          hostname: "github.com",
          remote: "origin",
          sourceProject: "author/repo",
          targetProject: "upstream/repo",
          sourceUrl: "https://github.com/author/repo.git",
          targetUrl: "https://github.com/upstream/repo.git",
        },
      };
      const record = {
        number: 42,
        state: "open",
        head: {
          ref: opts.branch,
          sha: "a".repeat(40),
          repo: source ? { full_name: source } : null,
        },
        base: { ref: "main", repo: target ? { full_name: target } : null },
      };
      const exact = {
        ...record,
        head: { ...record.head, repo: { full_name: "author/repo" } },
        base: { ...record.base, repo: { full_name: "upstream/repo" } },
      };
      const state = valid ? "found" : "unavailable";
      mocks.execFileAsync.mockResolvedValueOnce(reply(record));
      await expect(
        observeExistingGithubPrByNumber({ ...opts, prNumber: 42 }),
      ).resolves.toMatchObject({ state });
      mocks.execFileAsync.mockResolvedValueOnce(reply([record]));
      if (valid) mocks.execFileAsync.mockResolvedValueOnce(reply(exact));
      const calls = mocks.execFileAsync.mock.calls.length;
      await expect(observeExistingGithubPrByBranch(opts)).resolves.toMatchObject({ state });
      expect(mocks.execFileAsync).toHaveBeenCalledTimes(calls + (valid ? 2 : 1));
      mocks.execFileAsync
        .mockResolvedValueOnce(reply([exact]))
        .mockResolvedValueOnce(reply(record));
      await expect(observeExistingGithubPrByBranch(opts)).resolves.toMatchObject({ state });
      mocks.execFileAsync.mockResolvedValueOnce(reply([record]));
      const prefixed = await tryLookupExistingGithubPrByBranchPrefix({
        ...opts,
        branchPrefix: "task/T-1/",
      });
      expect(prefixed?.prNumber).toBe(valid ? 42 : undefined);
      mocks.execFileAsync.mockResolvedValueOnce(reply(record));
      const created = await tryCreateGithubPr({ ...opts, title: "title", body: "body" });
      if (valid) expect(created.observed?.prNumber).toBe(42);
      else {
        expect(created).toMatchObject({ observed: null, artifactState: "remote_failed" });
        expect(created.stagedReason).toContain("create outcome uncertain");
      }
    },
  );

  it("persists open and merged PR identity in local metadata", () => {
    const base = {
      prNumber: 123,
      prUrl: "https://github.com/example/repo/pull/123",
      mergedAt: null,
      mergeCommit: null,
      base: "main",
      headSha: "abc123",
    };

    expect(shouldPersistObservedGithubPrIdentity({ ...base, status: "OPEN" })).toBe(true);
    expect(shouldPersistObservedGithubPrIdentity({ ...base, status: "MERGED" })).toBe(true);
    expect(shouldPersistObservedGithubPrIdentity({ ...base, status: "CLOSED" })).toBe(false);
    expect(shouldPersistObservedGithubPrIdentity(null)).toBe(false);
  });

  it("treats transport or API 404 as unavailable rather than authoritative absence", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockRejectedValueOnce(new Error("HTTP 404 Not Found"));

    const observation = await observeExistingGithubPrByNumber({
      gitRoot: "/repo",
      prNumber: 123,
      branch: "task/T-1/work",
      baseBranch: "main",
    });
    expect(observation.state).toBe("unavailable");
    expect("reason" in observation ? observation.reason : undefined).toMatch(/404|not found/iu);
    expectGithubApiTransport("repos/example/repo/pulls/123");
  });

  it("treats a successful nonempty malformed branch payload as unavailable", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ state: "open" }]) });

    await expect(
      observeExistingGithubPrByBranch({
        gitRoot: "/repo",
        branch: "task/T-1/work",
        baseBranch: "main",
      }),
    ).resolves.toEqual({
      state: "unavailable",
      reason: "GitHub branch lookup returned no valid PR records",
    });
    expectGithubApiTransport(
      "repos/example/repo/pulls?state=all&head=example%3Atask%2FT-1%2Fwork&base=main",
    );
  });

  it("refreshes a branch lookup through the exact PR endpoint before reporting mergeability", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          {
            number: 123,
            state: "open",
            head: { ref: "task/T-1/work", sha: "head-from-list" },
            base: { ref: "main" },
          },
        ]),
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          number: 123,
          html_url: "https://github.com/example/repo/pull/123",
          state: "open",
          merged_at: null,
          mergeable: false,
          mergeable_state: "dirty",
          head: { ref: "task/T-1/work", sha: "head-from-detail" },
          base: { ref: "main", sha: "base-from-detail" },
        }),
      });

    await expect(
      observeExistingGithubPrByBranch({
        gitRoot: "/repo",
        branch: "task/T-1/work",
        baseBranch: "main",
      }),
    ).resolves.toMatchObject({
      state: "found",
      pr: {
        prNumber: 123,
        headSha: "head-from-detail",
        baseSha: "base-from-detail",
        mergeability: { state: "conflicting", mergeable: false, providerState: "dirty" },
      },
    });
    expect(mocks.resolveGhCommand).toHaveBeenCalledTimes(2);
    expect(mocks.ghEnv).toHaveBeenCalledTimes(2);
    expect(mocks.withGhTransportRetry).toHaveBeenNthCalledWith(1, expect.any(Function), {
      label:
        "running gh api repos/example/repo/pulls?state=all&head=example%3Atask%2FT-1%2Fwork&base=main",
    });
    expect(mocks.withGhTransportRetry).toHaveBeenNthCalledWith(2, expect.any(Function), {
      label: "running gh api repos/example/repo/pulls/123",
    });
    expect(mocks.execFileAsync).toHaveBeenLastCalledWith(
      "gh-wrapper",
      ["--hostname", "github.example", "api", "repos/example/repo/pulls/123"],
      {
        cwd: "/repo",
        env: { GH_CONFIG_DIR: "/gh-config" },
        maxBuffer: 10 * 1024 * 1024,
      },
    );
  });

  it("uses the hosted branch name when a task records an origin tracking ref", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          {
            number: 123,
            state: "open",
            head: { ref: "task/T-1/work", sha: "head" },
            base: { ref: "main" },
          },
        ]),
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          number: 123,
          html_url: "https://github.com/example/repo/pull/123",
          state: "open",
          head: { ref: "task/T-1/work", sha: "head" },
          base: { ref: "main", sha: "base" },
        }),
      });
    await expect(
      observeExistingGithubPrByBranch({
        gitRoot: "/repo",
        branch: "task/T-1/work",
        baseBranch: "origin/main",
      }),
    ).resolves.toMatchObject({ state: "found", pr: { base: "main" } });
    expect(mocks.withGhTransportRetry).toHaveBeenNthCalledWith(1, expect.any(Function), {
      label:
        "running gh api repos/example/repo/pulls?state=all&head=example%3Atask%2FT-1%2Fwork&base=main",
    });
  });

  it("creates a GitHub PR against the hosted branch name", async () => {
    mocks.execFileAsync.mockImplementationOnce(async (_command, args: string[]) => {
      const input = args[args.indexOf("--input") + 1];
      const payload = JSON.parse(await readFile(input, "utf8")) as { base: string };
      expect(payload.base).toBe("main");
      return {
        stdout: JSON.stringify({
          number: 123,
          html_url: "https://github.com/example/repo/pull/123",
          state: "open",
          head: { ref: "task/T-1/work", sha: "head" },
          base: { ref: "main", sha: "base" },
        }),
      };
    });
    await expect(
      tryCreateGithubPr({
        gitRoot: "/repo",
        branch: "task/T-1/work",
        baseBranch: "origin/main",
        title: "Test",
        body: "Test",
        identity: {
          provider: "github",
          hostname: "github.com",
          remote: "origin",
          sourceProject: "example/repo",
          targetProject: "example/repo",
          sourceUrl: "https://github.com/example/repo.git",
          targetUrl: "https://github.com/example/repo.git",
        },
      }),
    ).resolves.toMatchObject({ observed: { prNumber: 123, base: "main" } });
  });

  it.each([
    ["omitted mergeability fields", {}, { state: "unknown", mergeable: null, providerState: null }],
    [
      "contradictory false and unknown mergeability",
      { mergeable: false, mergeable_state: "unknown" },
      { state: "unknown", mergeable: false, providerState: "unknown" },
    ],
    [
      "pending unknown mergeability",
      { mergeable: null, mergeable_state: "unknown" },
      { state: "pending", mergeable: null, providerState: "unknown" },
    ],
    [
      "unsettled null and pending mergeability",
      { mergeable: null, mergeable_state: "pending" },
      { state: "unknown", mergeable: null, providerState: "pending" },
    ],
    [
      "coherent clean mergeability",
      { mergeable: true, mergeable_state: "clean" },
      { state: "not_conflicting", mergeable: true, providerState: "clean" },
    ],
    [
      "coherent behind mergeability",
      { mergeable: true, mergeable_state: "behind" },
      { state: "not_conflicting", mergeable: true, providerState: "behind" },
    ],
    [
      "coherent unstable mergeability",
      { mergeable: true, mergeable_state: "unstable" },
      { state: "not_conflicting", mergeable: true, providerState: "unstable" },
    ],
    [
      "coherent blocked mergeability",
      { mergeable: true, mergeable_state: "blocked" },
      { state: "not_conflicting", mergeable: true, providerState: "blocked" },
    ],
    [
      "contradictory true and dirty mergeability",
      { mergeable: true, mergeable_state: "dirty" },
      { state: "unknown", mergeable: true, providerState: "dirty" },
    ],
    [
      "contradictory true and conflicting mergeability",
      { mergeable: true, mergeable_state: "conflicting" },
      { state: "unknown", mergeable: true, providerState: "conflicting" },
    ],
    [
      "settled conflicting mergeability",
      { mergeable: false, mergeable_state: "dirty" },
      { state: "conflicting", mergeable: false, providerState: "dirty" },
    ],
  ])("normalizes %s conservatively", async (_label, mergeability, expected) => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          number: 123,
          html_url: "https://github.com/example/repo/pull/123",
          state: "open",
          merged_at: null,
          head: { ref: "task/T-1/work", sha: "head" },
          base: { ref: "main", sha: "base-head" },
          ...mergeability,
        }),
      });

    await expect(
      observeExistingGithubPrByNumber({
        gitRoot: "/repo",
        prNumber: 123,
        branch: "task/T-1/work",
        baseBranch: "main",
      }),
    ).resolves.toMatchObject({ state: "found", pr: { mergeability: expected } });
    expectGithubApiTransport("repos/example/repo/pulls/123");
  });

  it("keeps a valid successful identity mismatch as authoritative absence", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          number: 123,
          html_url: "https://github.com/example/repo/pull/123",
          state: "open",
          merged_at: null,
          head: { ref: "task/T-2/other", sha: "head" },
          base: { ref: "main" },
        }),
      });

    await expect(
      observeExistingGithubPrByNumber({
        gitRoot: "/repo",
        prNumber: 123,
        branch: "task/T-1/work",
        baseBranch: "main",
      }),
    ).resolves.toEqual({ state: "not_found" });
    expectGithubApiTransport("repos/example/repo/pulls/123");
  });

  it("keeps branch-prefix lookup transport and filtering semantics", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          {
            number: 122,
            state: "open",
            head: { ref: "task/T-2/other", sha: "other-head" },
            base: { ref: "main" },
          },
          {
            number: 123,
            html_url: "https://github.com/example/repo/pull/123",
            state: "open",
            merged_at: null,
            mergeable: false,
            mergeable_state: "dirty",
            head: { ref: "task/T-1/work", sha: "head" },
            base: { ref: "main", sha: "base-head" },
          },
        ]),
      });

    await expect(
      tryLookupExistingGithubPrByBranchPrefix({
        gitRoot: "/repo",
        branchPrefix: "task/T-1/",
        baseBranch: "main",
      }),
    ).resolves.toMatchObject({
      prNumber: 123,
      status: "OPEN",
      base: "main",
      headSha: "head",
      baseSha: "base-head",
      headRef: "task/T-1/work",
      mergeability: { state: "conflicting", mergeable: false, providerState: "dirty" },
    });
    expectGithubApiTransport("repos/example/repo/pulls?state=all&per_page=100&base=main");
  });

  it("keeps branch-prefix lookup unavailable as null", async () => {
    mocks.execFileAsync
      .mockResolvedValueOnce({ stdout: "https://github.com/example/repo.git\n" })
      .mockRejectedValueOnce(new Error("authentication required"));

    await expect(
      tryLookupExistingGithubPrByBranchPrefix({
        gitRoot: "/repo",
        branchPrefix: "task/T-1/",
      }),
    ).resolves.toBeNull();
  });
});
