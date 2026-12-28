import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PrPublicationPayload } from "./auto-commit.js";

import { execFileAsync, runProcess } from "@agentplaneorg/core/process";
import {
  isTransientGhTransportError,
  normalizeGhTransportError,
  resolveGhCommand,
  withGhTransportRetry,
} from "../../shared/gh-transport.js";
import { ghEnv } from "./gh-api.js";
import type { GitHostIdentity } from "./git-host-identity.js";

type GithubPullLookupRecord = {
  number?: number;
  title?: string;
  body?: string;
  html_url?: string | null;
  state?: string | null;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  head?: {
    ref?: string | null;
    sha?: string | null;
    repo?: { full_name?: string | null } | null;
  } | null;
  base?: {
    ref?: string | null;
    sha?: string | null;
    repo?: { full_name?: string | null } | null;
  } | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
};

function matchesGithubFork(record: GithubPullLookupRecord, identity?: GitHostIdentity): boolean {
  if (!identity || identity.sourceProject === identity.targetProject) return true;
  return (
    record.head?.repo?.full_name === identity.sourceProject &&
    record.base?.repo?.full_name === identity.targetProject
  );
}

function githubBaseBranch(base: string | null | undefined, remote = "origin"): string {
  const value = base?.trim() ?? "";
  for (const prefix of [
    "refs/heads/",
    `refs/remotes/${remote}/`,
    `${remote}/`,
    "refs/remotes/origin/",
    "origin/",
  ]) {
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return value;
}

export type GithubPrMergeability = {
  state: "conflicting" | "not_conflicting" | "pending" | "unknown";
  mergeable: boolean | null;
  providerState: string | null;
};

export type ObservedGithubPr = {
  title?: string;
  body?: string;
  prNumber: number;
  prUrl: string | null;
  status: "OPEN" | "CLOSED" | "MERGED";
  mergedAt: string | null;
  mergeCommit: string | null;
  base: string | null;
  headSha: string | null;
  baseSha?: string | null;
  headRef?: string | null;
  mergeability?: GithubPrMergeability;
};

export type GithubPrLookupResult =
  | { state: "found"; pr: ObservedGithubPr }
  | { state: "not_found" }
  | { state: "unavailable"; reason: string };

const COHERENT_NON_CONFLICT_PROVIDER_STATES = new Set(["clean", "behind", "unstable", "blocked"]);

const PENDING_GITHUB_MERGEABILITY_PROVIDER_STATES = new Set([
  "unknown",
  "behind",
  "unstable",
  "blocked",
]);

function normalizedGithubMergeabilityState(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized.length > 0 ? normalized : null;
}

export function isSettledGithubPrConflict(mergeability: GithubPrMergeability | undefined): boolean {
  const providerState = normalizedGithubMergeabilityState(mergeability?.providerState);
  return (
    mergeability?.state === "conflicting" &&
    mergeability.mergeable === false &&
    (providerState === "dirty" || providerState === "conflicting")
  );
}

function isCoherentGithubPrNonConflict(mergeability: GithubPrMergeability | undefined): boolean {
  const providerState = normalizedGithubMergeabilityState(mergeability?.providerState);
  return (
    mergeability?.state === "not_conflicting" &&
    mergeability.mergeable === true &&
    providerState !== null &&
    COHERENT_NON_CONFLICT_PROVIDER_STATES.has(providerState)
  );
}

/**
 * Confirms only that GitHub gave internally coherent conflict information.
 * A `true` value with `behind`, `unstable`, or `blocked` is non-conflicting,
 * but remains subject to the ordinary update/check route rather than claiming
 * that the PR is currently merge-ready.
 */
export function hasCoherentGithubPrMergeability(
  mergeability: GithubPrMergeability | undefined,
): boolean {
  return isSettledGithubPrConflict(mergeability) || isCoherentGithubPrNonConflict(mergeability);
}

function parseGithubRepoFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const httpsMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/.exec(trimmed);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}

async function resolveGithubRepoFromOrigin(gitRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
      cwd: gitRoot,
      env: process.env,
    });
    return parseGithubRepoFromRemoteUrl(stdout);
  } catch {
    return null;
  }
}

function normalizeGithubPrMergeability(record: GithubPullLookupRecord): GithubPrMergeability {
  const providerState = normalizedGithubMergeabilityState(record.mergeable_state);
  const mergeable = typeof record.mergeable === "boolean" ? record.mergeable : null;
  if (mergeable === false && (providerState === "dirty" || providerState === "conflicting")) {
    return { state: "conflicting", mergeable, providerState };
  }
  if (
    mergeable === true &&
    providerState !== null &&
    COHERENT_NON_CONFLICT_PROVIDER_STATES.has(providerState)
  ) {
    return { state: "not_conflicting", mergeable, providerState };
  }
  if (
    mergeable === null &&
    providerState &&
    PENDING_GITHUB_MERGEABILITY_PROVIDER_STATES.has(providerState)
  ) {
    return { state: "pending", mergeable, providerState };
  }
  return { state: "unknown", mergeable, providerState };
}

function normalizeObservedGithubPr(record: GithubPullLookupRecord): ObservedGithubPr | null {
  const number = Number(record.number);
  if (!Number.isInteger(number) || number <= 0) return null;
  const state = record.state?.trim().toLowerCase() ?? "";
  const mergedAt = record.merged_at?.trim() ?? null;
  const status =
    mergedAt && mergedAt.length > 0
      ? "MERGED"
      : state === "open"
        ? "OPEN"
        : state === "closed"
          ? "CLOSED"
          : null;
  if (!status) return null;
  const prUrl = record.html_url?.trim() ?? null;
  const mergeCommit = record.merge_commit_sha?.trim() ?? null;
  const base = record.base?.ref?.trim() ?? null;
  const baseSha = record.base?.sha?.trim() ?? null;
  const headSha = record.head?.sha?.trim() ?? null;
  const headRef = record.head?.ref?.trim() ?? null;
  const mergeability = normalizeGithubPrMergeability(record);
  return {
    ...(record.title === undefined ? {} : { title: record.title }),
    ...(record.body === undefined ? {} : { body: record.body }),
    prNumber: number,
    prUrl,
    status,
    mergedAt,
    mergeCommit,
    base,
    headSha,
    baseSha,
    headRef,
    mergeability,
  };
}

function githubLookupUnavailable(err: unknown): GithubPrLookupResult {
  if ((err as { code?: string } | null)?.code === "ENOENT") {
    return { state: "unavailable", reason: "gh CLI is unavailable" };
  }
  const reason = normalizeGhTransportError(err).trim();
  return {
    state: "unavailable",
    reason: reason.length > 0 ? reason : "GitHub lookup failed without diagnostic output",
  };
}

async function runGithubApiJson(
  gitRoot: string,
  endpoint: string,
  hostname?: string,
): Promise<unknown> {
  const gh = resolveGhCommand();
  const { stdout } = await withGhTransportRetry(
    () =>
      execFileAsync(
        gh.command,
        [...gh.argsPrefix, "api", endpoint, ...(hostname ? ["--hostname", hostname] : [])],
        {
          cwd: gitRoot,
          env: ghEnv(),
          maxBuffer: 10 * 1024 * 1024,
        },
      ),
    { label: `running gh api ${endpoint}` },
  );
  return JSON.parse(stdout) as unknown;
}

async function observeGithubPrByNumberInRepo(opts: {
  gitRoot: string;
  repo: string;
  identity?: GitHostIdentity;
  hostname?: string;
  prNumber: number;
  branch?: string | null;
  baseBranch?: string | null;
}): Promise<GithubPrLookupResult> {
  const endpoint = `repos/${opts.repo}/pulls/${opts.prNumber}`;
  try {
    const parsed = await runGithubApiJson(opts.gitRoot, endpoint, opts.hostname);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: "unavailable", reason: "GitHub PR lookup returned an invalid payload" };
    }
    const record = parsed as GithubPullLookupRecord;
    if (!matchesGithubFork(record, opts.identity))
      return { state: "unavailable", reason: "GitHub PR does not confirm the fork repositories" };
    const observed = normalizeObservedGithubPr(record);
    if (!observed) {
      return { state: "unavailable", reason: "GitHub PR lookup returned an invalid PR record" };
    }
    const expectedBranch = opts.branch?.trim() ?? "";
    const observedBranch = record.head?.ref?.trim() ?? "";
    if (expectedBranch && !observedBranch) {
      return { state: "unavailable", reason: "GitHub PR lookup omitted the head branch" };
    }
    if (expectedBranch && observedBranch !== expectedBranch) return { state: "not_found" };
    const expectedBase = githubBaseBranch(opts.baseBranch);
    const observedBase = record.base?.ref?.trim() ?? "";
    if (expectedBase && !observedBase) {
      return { state: "unavailable", reason: "GitHub PR lookup omitted the base branch" };
    }
    if (expectedBase && observedBase !== expectedBase) return { state: "not_found" };
    return { state: "found", pr: observed };
  } catch (err) {
    return githubLookupUnavailable(err);
  }
}

export async function observeExistingGithubPrByBranch(opts: {
  gitRoot: string;
  branch: string;
  baseBranch?: string | null;
  requireUnique?: boolean;
  identity?: GitHostIdentity;
}): Promise<GithubPrLookupResult> {
  const repo = opts.identity?.targetProject ?? (await resolveGithubRepoFromOrigin(opts.gitRoot));
  if (!repo) {
    return {
      state: "unavailable",
      reason: "origin is unavailable or is not a GitHub repository",
    };
  }
  const owner = (opts.identity?.sourceProject ?? repo).split("/")[0]?.trim() ?? "";
  if (!owner) {
    return { state: "unavailable", reason: "GitHub repository owner could not be resolved" };
  }

  const query = new URLSearchParams({ state: "all", head: `${owner}:${opts.branch}` });
  const baseBranch = githubBaseBranch(opts.baseBranch, opts.identity?.remote);
  if (baseBranch) query.set("base", baseBranch);
  const endpoint = `repos/${repo}/pulls?${query.toString()}`;

  try {
    const parsed = (await runGithubApiJson(
      opts.gitRoot,
      endpoint,
      opts.identity?.hostname,
    )) as GithubPullLookupRecord[];
    if (!Array.isArray(parsed)) {
      return { state: "unavailable", reason: "GitHub branch lookup returned a non-array payload" };
    }
    if (parsed.length === 0) return { state: "not_found" };
    if (parsed.some((record) => !matchesGithubFork(record, opts.identity)))
      return {
        state: "unavailable",
        reason: "GitHub branch lookup does not confirm the fork repositories",
      };
    const observedRecords = parsed
      .map((record) => normalizeObservedGithubPr(record))
      .filter((record): record is ObservedGithubPr => record !== null);
    if (opts.requireUnique && observedRecords.length > 1) {
      return {
        state: "unavailable",
        reason: `GitHub branch lookup returned multiple PR records for the exact branch and base: ${observedRecords.length}`,
      };
    }
    const observed = observedRecords[0];
    if (observed) {
      return await observeGithubPrByNumberInRepo({
        gitRoot: opts.gitRoot,
        repo,
        identity: opts.identity,
        hostname: opts.identity?.hostname,
        prNumber: observed.prNumber,
        branch: opts.branch,
        baseBranch,
      });
    }
    return {
      state: "unavailable",
      reason: "GitHub branch lookup returned no valid PR records",
    };
  } catch (err) {
    return githubLookupUnavailable(err);
  }
}

export async function tryLookupExistingGithubPrByBranch(opts: {
  gitRoot: string;
  branch: string;
  baseBranch?: string | null;
  identity?: GitHostIdentity;
}): Promise<ObservedGithubPr | null> {
  const result = await observeExistingGithubPrByBranch(opts);
  return result.state === "found" ? result.pr : null;
}

export async function observeExistingGithubPrByNumber(opts: {
  gitRoot: string;
  prNumber: number;
  branch?: string | null;
  baseBranch?: string | null;
  identity?: GitHostIdentity;
}): Promise<GithubPrLookupResult> {
  if (!Number.isInteger(opts.prNumber) || opts.prNumber <= 0) {
    return { state: "unavailable", reason: "GitHub PR number is invalid" };
  }
  const repo = opts.identity?.targetProject ?? (await resolveGithubRepoFromOrigin(opts.gitRoot));
  if (!repo) {
    return {
      state: "unavailable",
      reason: "origin is unavailable or is not a GitHub repository",
    };
  }
  return await observeGithubPrByNumberInRepo({
    ...opts,
    hostname: opts.identity?.hostname,
    repo,
    baseBranch: githubBaseBranch(opts.baseBranch, opts.identity?.remote),
  });
}

export async function tryLookupExistingGithubPrByNumber(opts: {
  gitRoot: string;
  prNumber: number;
  branch?: string | null;
  baseBranch?: string | null;
  identity?: GitHostIdentity;
}): Promise<ObservedGithubPr | null> {
  const result = await observeExistingGithubPrByNumber(opts);
  return result.state === "found" ? result.pr : null;
}

export async function tryLookupExistingGithubPrByBranchPrefix(opts: {
  gitRoot: string;
  branchPrefix: string;
  baseBranch?: string | null;
  identity?: GitHostIdentity;
}): Promise<ObservedGithubPr | null> {
  const repo = opts.identity?.targetProject ?? (await resolveGithubRepoFromOrigin(opts.gitRoot));
  if (!repo) return null;
  const query = new URLSearchParams({ state: "all", per_page: "100" });
  const baseBranch = githubBaseBranch(opts.baseBranch, opts.identity?.remote);
  if (baseBranch) query.set("base", baseBranch);
  const endpoint = `repos/${repo}/pulls?${query.toString()}`;
  const branchPrefix = opts.branchPrefix.trim();
  if (!branchPrefix) return null;

  try {
    const parsed = (await runGithubApiJson(
      opts.gitRoot,
      endpoint,
      opts.identity?.hostname,
    )) as GithubPullLookupRecord[];
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    for (const record of parsed) {
      const headRef = record.head && "ref" in record.head ? String(record.head.ref ?? "") : "";
      if (!headRef.startsWith(branchPrefix) || !matchesGithubFork(record, opts.identity)) continue;
      const observed = normalizeObservedGithubPr(record);
      if (observed?.status === "OPEN" || observed?.status === "MERGED") return observed;
    }
    return null;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT") return null;
    const message = normalizeGhTransportError(err);
    if (message.trim().length > 0) return null;
    return null;
  }
}

export function shouldPersistObservedGithubPrIdentity(observed: ObservedGithubPr | null): boolean {
  return observed?.status === "OPEN" || observed?.status === "MERGED";
}

function formatUnpublishedRemoteHeadReason(branch: string): string {
  return (
    `task branch ${branch} is not yet published on origin; push it with ` +
    `\`git push -u origin ${branch}\` and rerun \`agentplane pr open\``
  );
}

function isMissingRemoteHeadCreateError(err: unknown): boolean {
  const text = normalizeGhTransportError(err);
  if (!/\b422\b/i.test(text)) return false;
  return (
    /head sha/i.test(text) ||
    /head ref/i.test(text) ||
    /head.*must be a branch/i.test(text) ||
    /head.*not found/i.test(text) ||
    /field["']?\s*:\s*["']head["']/i.test(text) ||
    /field\s+head\b/i.test(text) ||
    /no commits between/i.test(text)
  );
}

function summarizeGithubPrCreateFailure(err: unknown): string {
  const text = normalizeGhTransportError(err);
  if ((err as { code?: string } | null)?.code === "ENOENT") {
    return "gh CLI is unavailable";
  }
  if (
    /authentication required/i.test(text) ||
    /not logged into github/i.test(text) ||
    /bad credentials/i.test(text) ||
    /permission denied/i.test(text) ||
    /\b401\b/i.test(text) ||
    /\b403\b/i.test(text)
  ) {
    return "GitHub auth or permissions unavailable";
  }
  if (isTransientGhTransportError(err)) {
    return "GitHub transport failed; retry `agentplane pr open`";
  }
  return "GitHub PR creation failed";
}

export async function tryCreateGithubPr(opts: {
  gitRoot: string;
  branch: string;
  baseBranch: string | null;
  title: string;
  body: string;
  expectedHead?: string | null;
  beforeWrite?: (payload: PrPublicationPayload) => Promise<void>;
  identity?: GitHostIdentity;
}): Promise<{
  observed: ObservedGithubPr | null;
  stagedReason: string | null;
  artifactState: "remote_staged" | "remote_failed" | null;
}> {
  opts = Object.freeze({
    ...opts,
    identity: opts.identity ? Object.freeze({ ...opts.identity }) : undefined,
  });
  const repo = opts.identity?.targetProject ?? (await resolveGithubRepoFromOrigin(opts.gitRoot));
  if (!repo) {
    return {
      observed: null,
      stagedReason: "GitHub origin repo unavailable",
      artifactState: "remote_staged",
    };
  }
  const baseBranch = githubBaseBranch(opts.baseBranch, opts.identity?.remote);
  if (!baseBranch) {
    return {
      observed: null,
      stagedReason: "base branch unresolved",
      artifactState: "remote_staged",
    };
  }
  let payloadDir: string | null = null;
  let attempted = false;
  try {
    const input = `${JSON.stringify({ title: opts.title, body: opts.body, head: opts.identity && opts.identity.sourceProject !== opts.identity.targetProject ? `${opts.identity.sourceProject.split("/")[0]}:${opts.branch}` : opts.branch, base: baseBranch })}\n`;
    const gh = resolveGhCommand();
    const args = [
      ...gh.argsPrefix,
      "api",
      `repos/${repo}/pulls`,
      ...(opts.identity ? ["--hostname", opts.identity.hostname] : []),
      "-X",
      "POST",
      "--input",
    ];
    const env = ghEnv();
    let stdout: string;
    if (opts.beforeWrite) {
      if (!opts.identity) throw new Error("Publication identity unavailable");
      await opts.beforeWrite({
        identity: opts.identity,
        branch: opts.branch,
        baseBranch: opts.baseBranch,
        title: opts.title,
        body: opts.body,
      });
      attempted = true;
      const result = await runProcess({
        command: gh.command,
        args: [...args, "-"],
        cwd: opts.gitRoot,
        env,
        input,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      stdout = result.stdout;
    } else {
      // Direct internal callers retain the existing file transport. Native publication always binds stdin.
      payloadDir = await mkdtemp(path.join(os.tmpdir(), "agentplane-pr-body-"));
      const payloadPath = path.join(payloadDir, "payload.json");
      await writeFile(payloadPath, input, { encoding: "utf8", mode: 0o600 });
      attempted = true;
      const result = await execFileAsync(gh.command, [...args, payloadPath], {
        cwd: opts.gitRoot,
        env,
        maxBuffer: 10 * 1024 * 1024,
      });
      stdout = result.stdout;
    }
    const record = JSON.parse(stdout) as GithubPullLookupRecord;
    const observed = matchesGithubFork(record, opts.identity)
      ? normalizeObservedGithubPr(record)
      : null;
    return observed
      ? { observed, stagedReason: null, artifactState: null }
      : {
          observed: null,
          stagedReason: "GitHub create outcome uncertain; response has no exact PR proof",
          artifactState: "remote_failed",
        };
  } catch (err) {
    if (isMissingRemoteHeadCreateError(err)) {
      return {
        observed: null,
        stagedReason: formatUnpublishedRemoteHeadReason(opts.branch),
        artifactState: "remote_staged",
      };
    }
    return {
      observed: null,
      stagedReason: attempted
        ? "GitHub create outcome uncertain; reconcile before another attempt"
        : summarizeGithubPrCreateFailure(err),
      artifactState: "remote_failed",
    };
  } finally {
    if (payloadDir) await rm(payloadDir, { recursive: true, force: true }).catch(() => null);
  }
}
