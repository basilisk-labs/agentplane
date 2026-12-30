import path from "node:path";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import type { AgentWorkOrderV2 } from "@agentplaneorg/core/schemas";
import type { KernelRecord } from "../../adapters/task-backend/kernel-record.js";
import {
  authenticReworkEvent,
  findReworkLineage,
  historicalAmendment,
  retainedIssuanceAuthority,
  historicalAmendmentWithFailedCheck,
} from "./kernel-rework-lineage.js";

function authenticatedPlanApproval(
  record: KernelRecord,
  plan: k.PlanRecord,
  allowRepositoryPolicy = false,
) {
  const matches: k.DomainEvent[] = [];
  for (const entry of record.aggregate.authority_lineage ?? []) {
    const parent = entry.authority;
    const repositoryPolicy =
      allowRepositoryPolicy &&
      entry.approval_mode === "repository_policy" &&
      parent.provenance.kind === "SYSTEM" &&
      parent.provenance.actor_id === "agentplane:kernel-controller" &&
      parent.provenance.parent_authority_digest === null &&
      parent.work_item_id === null;
    if (
      entry.observation !== null ||
      entry.approval_mode === null ||
      parent.plan_digest !== plan.digest ||
      parent.plan_revision !== plan.revision ||
      (allowRepositoryPolicy && entry.approval_mode === "repository_policy"
        ? !repositoryPolicy
        : parent.provenance.kind !== "USER" ||
          (allowRepositoryPolicy &&
            !/^USER(?::[A-Za-z0-9._@-]+)?$/u.test(parent.provenance.actor_id))) ||
      parent.provenance.actor_id !== plan.approval_actor_id ||
      parent.provenance.evidence_digest !== plan.approval_evidence_digest
    )
      continue;
    for (const event of record.events.filter((event) => event.kind === "plan_approved")) {
      const command: k.TaskCommand = {
        kind: "approve_plan",
        task_id: record.aggregate.id,
        expected_task_revision: event.task_revision - 1,
        expected_state_fingerprint: parent.repository_fingerprint,
        plan_revision: plan.revision,
        plan_digest: plan.digest,
        approval_evidence_digest: plan.approval_evidence_digest,
        authority_mode: entry.approval_mode,
      };
      if (authenticReworkEvent(record, event, command)) matches.push(event);
    }
  }
  return matches.length === 1 &&
    record.events.filter((event) => event.mutation_id === matches[0]!.mutation_id).length === 1
    ? matches[0]
    : null;
}

export function unchangedApprovedPlanHistory(
  record: KernelRecord,
  binding: Extract<NonNullable<AgentWorkOrderV2["canonical_binding"]>, { phase: "implementation" }>,
  orderId: string,
) {
  const aggregate = record.aggregate;
  const plans = [...aggregate.plan_history, aggregate.current_plan!];
  const authorities = new Set<k.Sha256Digest>();
  for (const { authority } of aggregate.authority_lineage ?? []) {
    if (
      authority.digest !== k.authorityDigest(authority) ||
      authority.task_id !== aggregate.id ||
      authority.repository_identity !== record.repository_identity ||
      !plans.some(
        (plan) =>
          plan.digest === authority.plan_digest && plan.revision === authority.plan_revision,
      ) ||
      (authority.provenance.parent_authority_digest !== null &&
        !authorities.has(authority.provenance.parent_authority_digest))
    )
      return false;
    authorities.add(authority.digest);
  }
  const indices = plans.flatMap((plan, index) =>
    plan.digest === binding.plan_digest && plan.revision === binding.plan_revision ? [index] : [],
  );
  if (indices.length !== 1) return false;
  const history = plans.slice(indices[0]);
  const definition = aggregate.work_items[binding.work_item_id]?.definition;
  if (!definition) return false;
  const authenticated: k.DomainEvent[] = [];
  for (const [index, plan] of history.entries()) {
    const historicalDefinition = plan.work_items.find((item) => item.id === binding.work_item_id);
    if (
      plan.revision !== binding.plan_revision + index ||
      plan.digest !== k.kernelDigest({ revision: plan.revision, work_items: plan.work_items }) ||
      !/^USER(?::[A-Za-z0-9._@-]+)?$/u.test(plan.approval_actor_id ?? "") ||
      !historicalDefinition ||
      k.kernelDigest(historicalDefinition) !== k.kernelDigest(definition)
    )
      return false;
    const approval = authenticatedPlanApproval(record, plan);
    if (approval) {
      authenticated.push(approval);
      continue;
    }
    if (index === 0) return false;
    const amended: k.DomainEvent[] = [];
    for (const entry of aggregate.authority_lineage ?? []) {
      if (
        entry.observation?.kind !== "plan_amendment" ||
        entry.authority.plan_digest !== plan.digest
      )
        continue;
      for (const event of record.events.filter((event) => event.kind === "plan_amended")) {
        const command = historicalAmendment(
          record,
          plan,
          event,
          entry.authority.repository_fingerprint,
        );
        const previous = history[index - 1]!;
        if (
          command &&
          plan.approval_evidence_digest ===
            k.planScopeExpansionApprovalDigest({
              task_id: aggregate.id,
              current_plan_digest: previous.digest,
              amended_plan_digest: plan.digest,
              actor_id: plan.approval_actor_id!,
            })
        )
          amended.push(event);
      }
    }
    if (
      amended.length !== 1 ||
      record.events.filter((event) => event.mutation_id === amended[0]!.mutation_id).length !== 1
    )
      return false;
    authenticated.push(amended[0]!);
  }
  const initial = authenticated[0];
  const current = authenticated.at(-1);
  const stop = aggregate.mutation_receipts[String(`semantic-stop:${orderId}`)];
  return (
    !!initial &&
    !!current &&
    !!stop &&
    initial.task_revision <= stop.before_revision &&
    current.task_revision > stop.after_revision &&
    current.task_revision <= aggregate.revision
  );
}

/** A historical BLOCKED check may cross a Plan boundary only through native USER amendments. */
export async function authenticNativePlanCorrection(
  directory: string,
  record: KernelRecord,
  old: Extract<NonNullable<AgentWorkOrderV2["canonical_binding"]>, { phase: "implementation" }>,
  current: Extract<NonNullable<AgentWorkOrderV2["canonical_binding"]>, { phase: "implementation" }>,
  stopRevision: number,
  oldOrderId: string,
) {
  if (old.plan_digest === current.plan_digest && old.plan_revision === current.plan_revision)
    return old.contract_digest === current.contract_digest;
  const history = findReworkLineage(record, old.work_item_id);
  const plans = [...record.aggregate.plan_history, record.aggregate.current_plan];
  const oldIndex = plans.findIndex(
    (plan) => plan?.digest === old.plan_digest && plan.revision === old.plan_revision,
  );
  const originalDefinition = plans[oldIndex]?.work_items.find(
    (item) => item.id === old.work_item_id,
  );
  if (
    !history ||
    oldIndex === -1 ||
    originalDefinition?.contract_digest !== old.contract_digest ||
    current.attempt !== old.attempt + 1 ||
    plans.at(-1)?.digest !== current.plan_digest ||
    plans.at(-1)?.revision !== current.plan_revision ||
    oldIndex >= plans.length - 1 ||
    old.task_id !== current.task_id ||
    old.repository_identity !== current.repository_identity ||
    old.work_item_id !== current.work_item_id ||
    record.aggregate.current_plan?.state !== "APPROVED" ||
    record.aggregate.work_items[current.work_item_id]?.definition.contract_digest !==
      current.contract_digest
  )
    return false;
  let previousRevision = stopRevision;
  let previousPlan = plans[oldIndex]!;
  for (const [index, plan] of plans.slice(oldIndex + 1).entries()) {
    if (!plan) return false;
    const lineage = record.aggregate.authority_lineage ?? [];
    const authorityIndex = lineage.findIndex(
      (entry) =>
        entry.observation?.kind === "plan_amendment" && entry.authority.plan_digest === plan.digest,
    );
    const authority = lineage[authorityIndex];
    const parent = lineage[authorityIndex - 1]?.authority;
    if (authority?.observation?.kind !== "plan_amendment") return false;
    if (
      !parent ||
      previousPlan.state !== "SUPERSEDED" ||
      plan.revision !== previousPlan.revision + 1 ||
      plan.digest !== k.kernelDigest({ revision: plan.revision, work_items: plan.work_items }) ||
      !/^USER(?::[A-Za-z0-9._@-]+)?$/u.test(plan.approval_actor_id ?? "") ||
      plan.approval_evidence_digest !==
        k.planScopeExpansionApprovalDigest({
          task_id: record.aggregate.id,
          current_plan_digest: previousPlan.digest,
          amended_plan_digest: plan.digest,
          actor_id: plan.approval_actor_id!,
        }) ||
      parent.plan_digest !== previousPlan.digest ||
      parent.plan_revision !== previousPlan.revision ||
      k.planAmendmentScopeRoots({ current: previousPlan, amended: plan, authority: parent }) ===
        null
    )
      return false;
    const matches = [];
    for (const event of record.events.filter(
      (candidate) =>
        candidate.kind === "plan_amended" && candidate.task_revision > previousRevision,
    )) {
      const command = await historicalAmendmentWithFailedCheck(
        record,
        plan,
        event,
        authority.observation.previous_fingerprint,
        directory,
      );
      if (
        command &&
        (index > 0 ||
          (command.kind === "amend_plan" &&
            command.required_check_correction?.failed_work_order_id === oldOrderId))
      )
        matches.push(event);
    }
    if (matches.length !== 1) return false;
    previousRevision = matches[0]!.task_revision;
    previousPlan = plan;
  }
  return true;
}

// A nonmaterial amendment inherits the approval. Its command carries no authority delta.
export function authenticatedNarrowing(
  record: KernelRecord,
  prior: AgentWorkOrderV2,
  order: AgentWorkOrderV2,
  resumeId: string,
  stopRevision: number,
) {
  const aggregate = record.aggregate;
  const current = aggregate.current_plan;
  const source = aggregate.plan_history.at(-1);
  const old = prior.canonical_binding;
  const binding = order.canonical_binding;
  const child = aggregate.authority_lineage?.at(-1);
  const parent = aggregate.authority_lineage?.at(-2)?.authority;
  if (
    source?.work_items.length !== 1 ||
    current?.state !== "APPROVED" ||
    source.state !== "SUPERSEDED" ||
    old?.phase !== "implementation" ||
    binding?.phase !== "implementation" ||
    parent?.work_item_id !== null ||
    child?.observation?.kind !== "plan_amendment" ||
    child.observation.added_scope_roots?.length ||
    child.authority.work_item_id !== null ||
    parent.plan_digest !== source.digest ||
    child.authority.plan_digest !== current.digest ||
    current.revision !== source.revision + 1 ||
    old.plan_digest !== source.digest ||
    !authenticatedPlanApproval(record, source, true) ||
    current.approval_actor_id !== source.approval_actor_id ||
    !source.approval_evidence_digest ||
    current.approval_evidence_digest !== source.approval_evidence_digest ||
    aggregate.state !== "ACTIVE" ||
    aggregate.effects.some((e) => ["PREPARED", "PENDING", "IN_DOUBT"].includes(e.state)) ||
    order.task.revision !== aggregate.revision ||
    order.task.work_item_id !== binding.work_item_id ||
    prior.task.revision !== stopRevision - 1 ||
    prior.task.work_item_id !== old.work_item_id ||
    !retainedIssuanceAuthority(record, prior) ||
    !retainedIssuanceAuthority(record, order) ||
    old.authority_digest === parent.digest ||
    prior.state_fingerprint.worktree !== order.state_fingerprint.worktree ||
    binding.authority_digest === child.authority.digest
  )
    return false;
  const id = binding.work_item_id;
  const runtime = aggregate.work_items[id];
  const before = source.work_items.find((item) => item.id === id);
  const after = current.work_items.find((item) => item.id === id);
  if (
    !before ||
    !after ||
    runtime?.state !== "EXECUTING" ||
    runtime.attempt !== binding.attempt ||
    !runtime.claim_id ||
    runtime.claim_id !== binding.claim_id ||
    runtime.claim_id === old.claim_id ||
    runtime.result_digest !== null ||
    runtime.validation !== null ||
    runtime.output_manifests.length > 0 ||
    k.workItemResourceConflicts(runtime, Object.values(aggregate.work_items)).length > 0 ||
    k.kernelDigest(runtime.definition) !== k.kernelDigest(after)
  )
    return false;
  const contract = record.documents?.contracts[binding.contract_digest];
  if (!contract || k.kernelDigest(contract) !== binding.contract_digest) return false;
  const criteria = contract.acceptance_criteria.map((description, index) => ({
    id: `criterion-${index + 1}`,
    description,
    required: true,
  }));
  const prev = before.execution_requirements;
  const next = after.execution_requirements;
  for (const [issued, requirements] of [
    [prior, prev],
    [order, next],
  ] as const) {
    const roots = requirements.scope_roots.map((root) =>
      path.resolve(order.state_fingerprint.worktree, root),
    );
    if (
      issued.role !== contract.role ||
      issued.task.objective !== contract.objective ||
      k.kernelDigest(issued.task.acceptance_criteria) !== k.kernelDigest(criteria) ||
      k.kernelDigest(issued.authority.writable_roots) !== k.kernelDigest(roots) ||
      issued.authority.external_side_effects.length > 0 ||
      (issued.authority.network !== "deny" &&
        !requirements.external_effects.includes("network_read"))
    )
      return false;
  }
  if (
    next.scope_roots.length === 0 ||
    !k.executionRequirementsAreSubset(prev, next) ||
    k.executionRequirementsAreSubset(next, prev)
  )
    return false;
  const expected = [
    { ...before, execution_requirements: { ...prev, scope_roots: next.scope_roots } },
  ];
  if (
    k.kernelDigest(expected) !== k.kernelDigest(current.work_items) ||
    [source, current].some(
      (plan) =>
        plan.digest !== k.kernelDigest({ revision: plan.revision, work_items: plan.work_items }),
    )
  )
    return false;

  const tail = record.events.filter((e) => e.task_revision > stopRevision);
  const [resume, amend, continued, claim, begin] = tail;
  if (
    !resume ||
    !amend ||
    !continued ||
    !claim ||
    !begin ||
    tail.length !== 5 ||
    begin.task_revision !== aggregate.revision ||
    tail.some((e, i) => e.task_revision !== stopRevision + i + 1) ||
    resume.mutation_id !== resumeId
  )
    return false;
  const fingerprint = parent.repository_fingerprint;
  const base = { task_id: aggregate.id, expected_state_fingerprint: fingerprint };
  function transition(
    event: k.DomainEvent,
    action: "resume" | "claim" | "begin",
    claim_id: string,
  ) {
    return (
      event.kind === "work_item_transitioned" &&
      authenticReworkEvent(record, event, {
        ...base,
        kind: "transition_work_item",
        action,
        work_item_id: id,
        claim_id,
        expected_task_revision: event.task_revision - 1,
      })
    );
  }
  return (
    transition(resume, "resume", old.claim_id) &&
    !!historicalAmendment(record, current, amend, fingerprint, undefined, null) &&
    continued.kind === "authority_continued" &&
    authenticReworkEvent(record, continued, {
      ...base,
      kind: "continue_authority",
      expected_task_revision: amend.task_revision,
      record: child,
    }) &&
    transition(claim, "claim", binding.claim_id) &&
    transition(begin, "begin", binding.claim_id)
  );
}
