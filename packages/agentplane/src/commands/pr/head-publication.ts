import { gitProofEnv } from "@agentplaneorg/core/git";
import { execFileAsync } from "@agentplaneorg/core/process";
import type { GitHostIdentity } from "./internal/git-host-identity.js";
import { gitBranchUpstream, gitProofIsAncestor, gitRevParse } from "../shared/git-ops.js";

export async function readPublicationHead(gitRoot: string, target: string, ref: string) {
  const { stdout: output } = await execFileAsync("git", ["ls-remote", "--heads", target, ref], {
    cwd: gitRoot,
    env: gitProofEnv(),
  });
  if (!output) return null;
  const match = /^([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\n]+)\n$/.exec(output);
  if (match?.[2] !== ref) throw new Error("Ambiguous remote publication head");
  return match[1];
}

type ProviderHeadObservation =
  | { state: "found"; headSha: string | null; identity?: GitHostIdentity }
  | { state: "not_found" }
  | { state: "unavailable"; reason: string }
  | null;

type PublicationEvidence = {
  localHeadSha: string;
  upstreamRef: string | null;
  upstreamHeadSha: string | null;
  hostedHeadSha: string | null;
};

export type PrHeadPublicationStatus =
  | ({ state: "aligned" } & PublicationEvidence)
  | ({
      state: "unpublished";
      reason: "missing_upstream" | "upstream_head_mismatch";
    } & PublicationEvidence)
  | ({ state: "hosted_mismatch" } & PublicationEvidence)
  | ({ state: "not_applicable"; reason: "remote_pr_not_found" } & PublicationEvidence)
  | {
      state: "unavailable";
      reason: string;
      localHeadSha: string | null;
      upstreamRef: string | null;
      upstreamHeadSha: string | null;
      hostedHeadSha: string | null;
    };

export async function resolvePrHeadPublicationStatus(opts: {
  gitRoot: string;
  branch: string | null;
  localHeadSha: string | null;
  providerObservation: ProviderHeadObservation;
}): Promise<PrHeadPublicationStatus> {
  if (!opts.branch || !opts.localHeadSha) {
    return {
      state: "unavailable",
      reason: "task branch or local branch head is unavailable",
      localHeadSha: opts.localHeadSha,
      upstreamRef: null,
      upstreamHeadSha: null,
      hostedHeadSha:
        opts.providerObservation?.state === "found" ? opts.providerObservation.headSha : null,
    };
  }

  // A fork's tracking ref describes the fetch repository, not the published branch.
  const identity =
    opts.providerObservation?.state === "found" ? opts.providerObservation.identity : undefined;
  const fork = identity && identity.sourceProject !== identity.targetProject;
  const upstreamRef = fork
    ? `refs/heads/${opts.branch}`
    : await gitBranchUpstream(opts.gitRoot, opts.branch).catch(() => null);
  const upstreamHeadSha = upstreamRef
    ? fork
      ? await readPublicationHead(opts.gitRoot, identity.sourceUrl, upstreamRef).catch(() => null)
      : await gitRevParse(opts.gitRoot, [upstreamRef]).catch(() => null)
    : null;
  const hostedHeadSha =
    opts.providerObservation?.state === "found" ? opts.providerObservation.headSha : null;
  const evidence = {
    localHeadSha: opts.localHeadSha,
    upstreamRef,
    upstreamHeadSha,
    hostedHeadSha,
  };

  if (!upstreamRef || !upstreamHeadSha) {
    return { state: "unpublished", reason: "missing_upstream", ...evidence };
  }
  if (upstreamHeadSha !== opts.localHeadSha) {
    if (hostedHeadSha === upstreamHeadSha) {
      try {
        if (await gitProofIsAncestor(opts.gitRoot, opts.localHeadSha, hostedHeadSha)) {
          return { state: "hosted_mismatch", ...evidence };
        }
      } catch {
        return { state: "unavailable", reason: "Local ancestry inspection failed", ...evidence };
      }
    }
    return { state: "unpublished", reason: "upstream_head_mismatch", ...evidence };
  }
  if (opts.providerObservation?.state === "unavailable") {
    return {
      state: "unavailable",
      reason: opts.providerObservation.reason,
      ...evidence,
    };
  }
  if (opts.providerObservation?.state === "not_found") {
    return { state: "not_applicable", reason: "remote_pr_not_found", ...evidence };
  }
  if (opts.providerObservation?.state === "found") {
    if (!hostedHeadSha) {
      return {
        state: "unavailable",
        reason: "Hosted change-request head SHA is unavailable",
        ...evidence,
      };
    }
    if (hostedHeadSha !== opts.localHeadSha) {
      return { state: "hosted_mismatch", ...evidence };
    }
  }
  return { state: "aligned", ...evidence };
}
