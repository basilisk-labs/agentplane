import { randomUUID } from "node:crypto";
import { execFileAsync } from "@agentplaneorg/core/process";
import { gitRefreshBranchTrackingRef } from "@agentplaneorg/core/git";
import { gitBranchUpstream, gitCurrentBranch } from "../shared/git-ops.js";
import { parseGitRemoteUrl, resolveGitHostIdentity } from "./internal/git-host-identity.js";
import { ghEnv } from "./internal/gh-api.js";
import type { ReviewedGitPublication } from "./internal/auto-commit.js";

const GIT_OBJECT_ID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export async function pushTaskBranchUpstreamIfConfigured(opts: {
  gitRoot: string;
  branch: string;
  reviewed?: ReviewedGitPublication;
  baseBranch?: string | null;
  prNumber?: number | null;
  taskId?: string | null;
  workflowDir?: string | null;
  tasksPath?: string | null;
}): Promise<boolean> {
  const raw = async (args: string[]) =>
    await execFileAsync("git", args, { cwd: opts.gitRoot, env: ghEnv() }).then(
      (result) => result.stdout,
    );
  const run = async (args: string[]) => await raw(args).then((result) => result.trim());
  const branch = opts.branch;
  const reviewed = opts.reviewed && { ...opts.reviewed };
  if ("reviewed" in opts && !reviewed) throw new Error("Publication identity changed");
  if ((await gitCurrentBranch(opts.gitRoot).then((result) => result.trim())) !== branch) {
    if (reviewed) throw new Error("Publication identity changed");
    return false;
  }
  await run(["check-ref-format", `refs/heads/${branch}`]);
  const localHead = await run(["rev-parse", `refs/heads/${branch}`]);
  if (!GIT_OBJECT_ID_PATTERN.test(localHead)) throw new Error("Invalid publication source");
  const upstream = await gitBranchUpstream(opts.gitRoot, branch).then((result) => result?.trim());
  const slash = upstream?.indexOf("/") ?? -1;
  const remote =
    upstream && slash > 0 ? upstream.slice(0, slash) : (reviewed?.provider?.remote ?? "origin");
  if (upstream && upstream.slice(slash + 1) !== branch)
    throw new Error("Publication upstream differs");
  try {
    await run(["remote", "get-url", remote]);
  } catch {
    if (reviewed) throw new Error("Publication identity changed");
    return false;
  }
  const identity = async () => {
    // Resolved URLs can be rewritten again when passed to push or ls-remote.
    const config = await raw(["config", "--null", "--name-only", "--list"]);
    if (
      config
        .split("\0")
        .some(
          (line) =>
            /^url\.[\s\S]*\.(?:insteadof|pushinsteadof)$/i.test(line) ||
            /^push\.pushoption$/i.test(line) ||
            new RegExp(
              `^remote\\.${remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.mirror$`,
              "i",
            ).test(line),
        )
    )
      throw new Error("Unsafe publication configuration");
    const fetchUrls = await raw(["remote", "get-url", "--all", remote]).then((result) =>
      result.replace(/\n$/, "").split("\n"),
    );
    const pushUrls = await raw(["remote", "get-url", "--push", "--all", remote]).then((result) =>
      result.replace(/\n$/, "").split("\n"),
    );
    if (fetchUrls.length !== 1 || pushUrls.length !== 1 || !fetchUrls[0] || !pushUrls[0])
      throw new Error("Ambiguous publication repository");
    if ([...fetchUrls, ...pushUrls].some((url) => url !== url.trim() || /[\r\n\0]/.test(url)))
      throw new Error("Ambiguous publication repository");
    const fetch = fetchUrls[0];
    const push = pushUrls[0];
    const a = parseGitRemoteUrl(fetch);
    const b = parseGitRemoteUrl(push);
    const provider = reviewed?.provider;
    const fork = provider && provider.source_project !== provider.target_project;
    if (fork) {
      if (
        provider.schema_version !== 1 ||
        !provider.kind ||
        provider.remote !== remote ||
        !a ||
        !b ||
        provider.hostname !== a.hostname ||
        provider.hostname !== b.hostname ||
        provider.target_project !== a.project ||
        provider.source_project !== b.project
      )
        throw new Error("Publication repositories differ");
      const live = await resolveGitHostIdentity({
        gitRoot: opts.gitRoot,
        branch,
        recorded: provider,
      });
      if (live.sourceUrl !== push || live.targetUrl !== fetch)
        throw new Error("Publication identity changed");
    } else if (
      fetch !== push &&
      !(a?.hostname === b?.hostname && a?.project === b?.project && a && b)
    )
      throw new Error("Publication repositories differ");
    return { fetch, push, fork };
  };
  const observed = await identity();
  const ref = `refs/heads/${branch}`;
  if (
    reviewed &&
    (reviewed.head !== localHead ||
      reviewed.ref !== ref ||
      reviewed.fetch !== observed.fetch ||
      reviewed.push !== observed.push)
  )
    throw new Error("Publication identity changed");
  const target = reviewed ?? { ...observed, head: localHead, ref };
  const observe = async () => {
    const output = await run(["ls-remote", "--heads", target.push, ref]);
    if (!output) return null;
    const lines = output.split(/\r?\n/);
    const fields = lines[0]!.split(/\s+/);
    if (
      lines.length !== 1 ||
      fields.length !== 2 ||
      fields[1] !== ref ||
      !GIT_OBJECT_ID_PATTERN.test(fields[0]!)
    )
      throw new Error("Invalid publication observation");
    return fields[0]!;
  };
  const assertSource = async () => {
    const current = await identity();
    if (
      current.fetch !== target.fetch ||
      current.push !== target.push ||
      (await gitCurrentBranch(opts.gitRoot).then((result) => result.trim())) !== branch ||
      (await run(["rev-parse", `refs/heads/${branch}`])) !== localHead
    )
      throw new Error("Publication identity changed");
  };
  const before = await observe();
  await assertSource();
  if (before !== localHead) {
    if ((await observe()) !== before) throw new Error("Publication remote changed");
    await assertSource();
    try {
      // Git can update the fetch remote's tracking refs even on a URL push.
      // Give a fork its own command-local remote without a fetch refspec.
      const forkRemote = observed.fork ? `ap-fork-${randomUUID()}` : null;
      await run([
        ...(forkRemote ? ["-c", `remote.${forkRemote}.url=${target.push}`] : []),
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        forkRemote ?? target.push,
        `${target.head}:${target.ref}`,
      ]);
    } catch (error) {
      // A transport failure can follow a committed write. Never resend or rewrite.
      await assertSource();
      if ((await observe()) !== localHead) throw error;
    }
  }
  await assertSource();
  if ((await observe()) !== localHead) throw new Error("Publication remote proof differs");
  if (observed.fork) return true;
  await run(["config", `branch.${branch}.remote`, remote]);
  await run(["config", `branch.${branch}.merge`, ref]);
  await gitRefreshBranchTrackingRef(opts.gitRoot, branch);
  return true;
}
