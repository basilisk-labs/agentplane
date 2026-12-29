import assert from "node:assert/strict";

import { digest } from "./internal/paired-m05/contract.mjs";
import { sumTokens } from "./internal/paired-m05/subscription-analysis.mjs";
import {
  parseSubscriptionTokens,
  tokenFields,
} from "./internal/paired-m05/subscription-contract.mjs";
import { PAIRED_CAMPAIGN_ARMS } from "./paired-production-driver.mjs";

const [minimal, previous, candidate] = PAIRED_CAMPAIGN_ARMS;
const pins = ["baseline", "endpoint", "model", "reasoning_effort", "verifier_digest"];
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

function samePins(expected, observed) {
  return pins.every((key) => expected[key] === observed?.[key]);
}

function requireId(value) {
  assert.ok(typeof value === "string" && value.trim(), "Missing identity");
}

function requireUnique(seen, value, label) {
  requireId(value);
  assert.ok(!seen.has(value), `Duplicate ${label}: ${value}`);
  seen.add(value);
}

function knownTokens(usage) {
  return Math.max(
    usage.totalTokens ?? 0,
    sumTokens([
      Math.max(usage.inputTokens ?? 0, usage.cachedInputTokens ?? 0),
      Math.max(usage.outputTokens ?? 0, usage.reasoningOutputTokens ?? 0),
    ]),
  );
}

function summarizeUsage(attempts, complete) {
  const lowerBound = sumTokens(attempts.map(({ usage }) => knownTokens(usage)));
  return {
    attempts: attempts.length,
    known_token_lower_bound: lowerBound,
    total_tokens: complete ? sumKnown(attempts.map(({ usage }) => usage.totalTokens)) : null,
    observed_tokens: Object.fromEntries(
      tokenFields.map((field) => [
        field,
        (complete || attempts.length > 0) && attempts.every(({ usage }) => usage[field] !== null)
          ? sumTokens(attempts.map(({ usage }) => usage[field]))
          : null,
      ]),
    ),
  };
}

function callIdentity({ id, assignment_id, run_id, episode_id, role, retry, status }) {
  return { id, assignment_id, run_id, episode_id, role, retry, status };
}

function summarizeAssignment(scheduled, run, observation, oracle, seenAttempts) {
  const { id, arm, pair_id, configuration } = scheduled;
  const status = run?.status ?? "unobserved";
  assert.ok(
    ["completed", "failed", "cancelled", "blocked", "unstarted", "unobserved"].includes(status),
  );
  assert.ok(!run || Array.isArray(run.attempts), "Missing run attempts");
  const registeredCalls = new Map();
  const episodeRetries = new Set();
  for (const call of observation?.calls ?? []) {
    requireId(call.id);
    assert.ok(!registeredCalls.has(call.id), "Duplicate roster call");
    const retryKey = JSON.stringify([call.episode_id, call.role, call.retry]);
    requireUnique(episodeRetries, retryKey, "roster episode/role/retry");
    registeredCalls.set(call.id, digest(callIdentity(call)));
  }
  const configured = samePins(configuration, run?.configuration);
  const runObserved = configured && observation?.run_id === run?.run_id;
  const attempts = (run?.attempts ?? []).map((attempt) => {
    requireUnique(seenAttempts, attempt.id, "attempt");
    requireId(attempt.episode_id);
    requireId(attempt.role);
    assert.ok(["completed", "failed", "cancelled", "blocked", "unknown"].includes(attempt.status));
    assert.ok(Number.isSafeInteger(attempt.retry) && attempt.retry >= 0);
    assert.ok(
      attempt.usage == null || (typeof attempt.usage === "object" && !Array.isArray(attempt.usage)),
      "Invalid token usage",
    );
    const processBytes = attempt.process_bytes ?? null;
    assert.ok(processBytes === null || (Number.isSafeInteger(processBytes) && processBytes >= 0));
    return {
      ...callIdentity(attempt),
      attributed:
        runObserved &&
        attempt.assignment_id === id &&
        attempt.run_id === run.run_id &&
        samePins(configuration, attempt.configuration) &&
        attempt.status !== "unknown" &&
        registeredCalls.get(attempt.id) === digest(callIdentity(attempt)),
      usage: parseSubscriptionTokens(attempt.usage),
      process_bytes: processBytes,
    };
  });

  const matchedAttempts = attempts.filter((attempt) => attempt.attributed);
  const accountingComplete =
    runObserved &&
    observation?.complete === true &&
    registeredCalls.size === attempts.length &&
    matchedAttempts.length === attempts.length &&
    (attempts.length === 0 ? observation.no_calls === true : observation.no_calls !== true);

  const subject = run && {
    scheduled,
    observation,
    run_id: run.run_id,
    status,
    result_digest: run.result_digest,
    implementation_episode_id: run.implementation_episode_id,
  };
  const executed =
    runObserved &&
    observation.calls.some(
      (call) =>
        call.assignment_id === id &&
        call.run_id === run.run_id &&
        call.episode_id === run.implementation_episode_id &&
        call.role === "EXECUTOR" &&
        call.status === "completed",
    );
  const receiptBound =
    runObserved &&
    typeof run.result_digest === "string" &&
    digestPattern.test(run.result_digest) &&
    oracle?.assignment_id === id &&
    oracle.verifier_digest === configuration.verifier_digest &&
    oracle.subject_digest === digest(subject);
  let qualityVerdict = "unverified";
  if (receiptBound && oracle.verified === false) qualityVerdict = "rejected";
  if (
    receiptBound &&
    status === "completed" &&
    oracle.verified === true &&
    typeof oracle.outcome_digest === "string" &&
    digestPattern.test(oracle.outcome_digest)
  ) {
    qualityVerdict = "accepted";
  }
  const accepted = qualityVerdict === "accepted" && (arm === minimal || executed);
  const usage = summarizeUsage(matchedAttempts, accountingComplete);
  const roles = new Map();
  for (const attempt of matchedAttempts) {
    if (!roles.has(attempt.role)) roles.set(attempt.role, []);
    roles.get(attempt.role).push(attempt);
  }
  return {
    id,
    arm,
    pair_id,
    configuration,
    status,
    accepted,
    quality_verdict: qualityVerdict,
    comparison_eligible: accepted && usage.total_tokens !== null,
    outcome_digest: accepted ? oracle.outcome_digest : null,
    ...usage,
    by_role: Object.fromEntries(
      [...roles].map(([role, calls]) => [role, summarizeUsage(calls, accountingComplete)]),
    ),
    attempt_records: attempts,
    process_bytes: accountingComplete
      ? sumKnown(attempts.map((attempt) => attempt.process_bytes))
      : null,
  };
}

function sumKnown(counts) {
  return counts.every((count) => count !== null) ? sumTokens(counts) : null;
}

function summarizeArm(rows) {
  const accepted = rows.filter((row) => row.accepted).length;
  const total = rows.length > 0 ? sumKnown(rows.map((row) => row.total_tokens)) : null;
  return {
    assigned: rows.length,
    accepted,
    acceptance_rate: rows.length > 0 ? accepted / rows.length : null,
    known_token_lower_bound: sumTokens(rows.map((row) => row.known_token_lower_bound)),
    total_tokens: total,
    tokens_per_accepted: accepted && total !== null ? total / accepted : null,
    process_bytes: rows.length > 0 ? sumKnown(rows.map((row) => row.process_bytes)) : null,
  };
}

function pairVerdict(pair) {
  const first = pair[0];
  if (pair.length !== PAIRED_CAMPAIGN_ARMS.length) return "missing_arm";
  if (!pair.every((row) => samePins(first.configuration, row.configuration))) {
    return "configuration_mismatch";
  }
  if (!pair.every((row) => row.accepted)) return "outcome_not_accepted";
  if (!pair.every((row) => row.outcome_digest === first.outcome_digest)) return "outcome_mismatch";
  return "equivalent";
}

function indexById(rows, key, label) {
  const entries = new Map();
  for (const row of rows) {
    requireId(row[key]);
    assert.ok(!entries.has(row[key]), `Duplicate ${label}: ${row[key]}`);
    entries.set(row[key], row);
  }
  return entries;
}

// The schedule, observer census, and oracle verdicts are independent fixture inputs.
// Their binding can be checked here. Their provenance belongs to the caller.
export function buildSyntheticReleaseUsageReport({
  schedule,
  observations,
  runs,
  outcomeReceipts,
}) {
  const scheduledIds = indexById(schedule, "id", "assignment");
  const observed = indexById(observations, "assignment_id", "observation");
  const byAssignment = indexById(runs, "assignment_id", "run assignment");
  indexById(runs, "run_id", "run");
  const receipts = indexById(outcomeReceipts, "assignment_id", "outcome receipt");
  const unexpectedAssignment = [observed, byAssignment, receipts].some((entries) =>
    [...entries.keys()].some((id) => !scheduledIds.has(id)),
  );
  const attemptIds = new Set();
  const observedAttemptIds = new Set();
  for (const observation of observations) {
    assert.ok(Array.isArray(observation.calls), "Missing observer call roster");
    for (const call of observation.calls) requireUnique(observedAttemptIds, call.id, "roster call");
  }
  const pairs = new Map();
  const rows = schedule.map((scheduled) => {
    const { id, arm, pair_id, configuration } = scheduled;
    requireId(pair_id);
    assert.ok(PAIRED_CAMPAIGN_ARMS.includes(arm), "Unknown arm");
    for (const key of pins) requireId(configuration?.[key]);
    assert.match(configuration.verifier_digest, digestPattern);
    const pair = pairs.get(pair_id) ?? [];
    assert.ok(!pair.some((row) => row.arm === arm), "Duplicate pair arm");
    const row = summarizeAssignment(
      scheduled,
      byAssignment.get(id),
      observed.get(id),
      receipts.get(id),
      attemptIds,
    );
    pair.push(row);
    pairs.set(pair_id, pair);
    return row;
  });
  const pairedOutcomes = [...pairs].map(([pair_id, pair]) => ({
    pair_id,
    verdict: pairVerdict(pair),
  }));
  const arms = Object.fromEntries(
    PAIRED_CAMPAIGN_ARMS.map((arm) => [arm, summarizeArm(rows.filter((row) => row.arm === arm))]),
  );
  const comparable =
    !unexpectedAssignment &&
    pairedOutcomes.length > 0 &&
    pairedOutcomes.every(({ verdict }) => verdict === "equivalent") &&
    rows.every((row) => row.comparison_eligible);
  const ratio = (numerator, denominator) =>
    comparable && arms[denominator].tokens_per_accepted > 0
      ? arms[numerator].tokens_per_accepted / arms[denominator].tokens_per_accepted
      : null;
  return {
    synthetic: true,
    unexpected_assignment_evidence: unexpectedAssignment,
    assignments: rows,
    paired_outcomes: pairedOutcomes,
    arms,
    synthetic_ratios: {
      candidate_to_previous: ratio(candidate, previous),
      candidate_to_minimal: ratio(candidate, minimal),
      previous_to_minimal: ratio(previous, minimal),
    },
  };
}
