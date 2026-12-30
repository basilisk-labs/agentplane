import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import {
  aggregate,
  authority,
  input,
  runtime,
  transitionCommand,
  amendmentCommand,
} from "../../../../core/src/tasks/task-kernel/kernel.test-fixtures.js";
import { makeKernelRecord, type KernelRecord } from "../../adapters/task-backend/kernel-record.js";
import type * as RuntimeModule from "./kernel-runtime-context.js";
import type * as BackendModule from "../shared/task-backend.js";

const mocks = vi.hoisted(() => ({ create: vi.fn(), commonDir: vi.fn() }));
vi.mock("./kernel-runtime-context.js", async (original) => ({
  ...(await original<typeof RuntimeModule>()),
  createKernelRuntime: mocks.create,
}));
vi.mock("../shared/task-backend.js", async (original) => ({
  ...(await original<typeof BackendModule>()),
  resolveCommandGitCommonDir: mocks.commonDir,
}));
import { cmdWorkItemResume } from "./kernel-work-item-resume.js";
import { nativeOrder } from "./kernel-rework-lineage.testkit.js";

const hash = k.kernelDigest;
const manualActor = { id: "USER", kind: "USER", transport: "manual" } as const;
export const repo = hash("repo");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

export async function fixtureRoot(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return { root, kernelRoot: path.join(root, "agentplane", "kernel") };
}
function proposedPlan(revision: number, work_items: k.PlanRecord["work_items"]): k.PlanRecord {
  return {
    revision,
    work_items,
    digest: hash({ revision, work_items }),
    state: "PROPOSED",
    approval_actor_id: null,
    approval_evidence_digest: null,
  };
}
export function claimAndBegin(
  record: KernelRecord,
  prefix = "",
  currentAuthority = record.aggregate.authority_lineage?.at(-1)?.authority ?? authority,
  target?: { id: string; claim: string; actor: k.KernelInput["actor"] },
) {
  for (const action of ["claim", "begin"] as const) {
    record = reduceRecord(record, {
      ...input(
        record.aggregate,
        {
          ...transitionCommand(record.aggregate, action),
          ...(target ? { work_item_id: target.id, claim_id: target.claim } : {}),
        },
        `${prefix}${action}`,
      ),
      authority: currentAuthority,
      ...(target ? { actor: target.actor } : {}),
    });
  }
  return record;
}
function reduceRecord(record: KernelRecord, value: Omit<k.KernelInput, "aggregate">) {
  const reduced = k.reduceTaskCommand({ ...value, aggregate: record.aggregate });
  if (reduced.kind !== "accepted") throw new Error(`fixture command: ${JSON.stringify(reduced)}`);
  return makeKernelRecord(
    record.repository_identity,
    reduced.aggregate,
    [...record.events, ...reduced.events],
    record.documents,
  );
}
type FixtureCommand = {
  [Kind in k.TaskCommand["kind"]]: Omit<
    Extract<k.TaskCommand, { kind: Kind }>,
    "task_id" | "expected_task_revision" | "expected_state_fingerprint"
  >;
}[k.TaskCommand["kind"]];
function fixtureInput(
  record: KernelRecord,
  command: FixtureCommand,
  mutation: string,
  authority: k.ExecutionAuthority | null,
  actor?: k.KernelInput["actor"],
) {
  const {
    action: _action,
    work_item_id: _item,
    claim_id: _claim,
    ...binding
  } = transitionCommand(record.aggregate, "claim");
  const { aggregate: _aggregate, ...value } = input(
    record.aggregate,
    { ...binding, ...command } as k.TaskCommand,
    mutation,
  );
  return { ...value, authority, ...(actor ? { actor } : {}) };
}
function approvePlan(
  record: KernelRecord,
  authority: k.ExecutionAuthority,
  mutation: string,
  actor: k.KernelInput["actor"] = manualActor,
) {
  const plan = record.aggregate.current_plan!;
  return reduceRecord(
    record,
    fixtureInput(
      record,
      {
        kind: "approve_plan",
        plan_revision: plan.revision,
        plan_digest: plan.digest,
        approval_evidence_digest: authority.provenance.evidence_digest,
        authority_mode: "manual_operator",
      },
      mutation,
      authority,
      actor,
    ),
  );
}
export async function readJSON<T = Record<string, unknown>>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}
export async function writeJSON(file: string, value: unknown) {
  await writeFile(file, JSON.stringify(value));
}
export function mockRuntime(root: string, state: { record: KernelRecord }) {
  const apply = vi.fn((value: Omit<k.KernelInput, "aggregate">) => {
    const next = reduceRecord(state.record, value);
    state.record = next;
    return Promise.resolve({ kind: "committed", record: next, receipts: [], replayed: false });
  });
  mocks.commonDir.mockResolvedValue(root);
  mocks.create.mockResolvedValue({
    adapter: { read: vi.fn(() => Promise.resolve({ kind: "canonical", record: state.record })) },
    input: vi.fn((payload: FixtureCommand, mutationId: string) => {
      const record = state.record;
      return Promise.resolve(
        fixtureInput(
          record,
          payload,
          mutationId,
          record.aggregate.authority_lineage?.at(-1)?.authority ?? authority,
        ),
      );
    }),
    lifecycle: { apply },
  });
  return apply;
}
export function bindingFor(
  initial: k.TaskAggregate,
  workItemId: string,
  repository_identity: k.Sha256Digest,
  repository_fingerprint: k.Sha256Digest,
  authority_digest: k.Sha256Digest,
) {
  const item = initial.work_items[workItemId]!;
  return {
    task_id: initial.id,
    repository_identity,
    repository_fingerprint,
    plan_revision: initial.current_plan!.revision,
    plan_digest: initial.current_plan!.digest,
    phase: "implementation" as const,
    work_item_id: workItemId,
    attempt: item.attempt,
    claim_id: item.claim_id!,
    contract_digest: item.definition.contract_digest!,
    authority_digest,
  };
}
export function approveReplan(
  initial: KernelRecord,
  result: unknown,
  workOrderId: k.Sha256Digest,
  workItemId = "kernel",
) {
  let record = initial;
  const parent = record.aggregate.authority_lineage!.at(-1)!.authority;
  const item = record.aggregate.work_items[workItemId]!;
  const request: k.ProspectiveScopeRequest = {
    task_id: record.aggregate.id,
    record_digest: record.digest,
    task_revision: record.aggregate.revision,
    plan_revision: parent.plan_revision,
    plan_digest: parent.plan_digest,
    work_item_id: workItemId,
    attempt: item.attempt,
    claim_id: item.claim_id!,
    contract_digest: item.definition.contract_digest!,
    work_order_id: workOrderId,
    result_digest: hash(result),
    result_authentication: "native_stop_receipt",
    stop_receipt_digest: hash(
      record.aggregate.mutation_receipts[String(`semantic-stop:${workOrderId}`)],
    ),
    parent_authority_digest: parent.digest,
    repository_fingerprint: parent.repository_fingerprint,
    intake_before_digest: hash("before"),
    intake_after_digest: hash("after"),
    scope_roots: ["fixture.test.ts"],
    repository_effects: [],
  };
  const child = {
    ...parent,
    scope_roots: [...parent.scope_roots, ...request.scope_roots].toSorted(),
    provenance: {
      ...parent.provenance,
      kind: "USER" as const,
      actor_id: "USER",
      parent_authority_digest: parent.digest,
    },
  };
  const grant: k.CanonicalAuthorityRecord = {
    authority: { ...child, digest: k.authorityDigest(child) },
    approval_mode: "manual_operator",
    observation: {
      kind: "prospective_scope_request",
      evidence_digest: k.prospectiveScopeApprovalEvidence(request, "USER"),
      previous_fingerprint: parent.repository_fingerprint,
      changed_paths: [],
      request_digest: hash(request),
      scope_request: request,
    },
  };
  const apply = (
    command: FixtureCommand,
    mutation: string,
    authority: k.ExecutionAuthority | null,
    actor: k.KernelInput["actor"] = manualActor,
  ) => {
    record = reduceRecord(record, fixtureInput(record, command, mutation, authority, actor));
  };
  apply({ kind: "approve_scope_request", record: grant }, `scope-request:${hash(request)}`, null);
  const revision = parent.plan_revision + 1;
  const work_items = record.aggregate.current_plan!.work_items;
  const proposal = proposedPlan(revision, work_items);
  const planning = {
    ...parent,
    scope_roots: [],
    repository_effects: [],
    external_effects: [],
    capabilities: [],
    resources: [],
    provenance: {
      kind: "SYSTEM" as const,
      actor_id: "controller",
      evidence_digest: hash("planning"),
      parent_authority_digest: null,
    },
  };
  apply(
    { kind: "propose_plan", plan: proposal },
    `result:${hash("replanned-result")}`,
    { ...planning, digest: k.authorityDigest(planning) },
    { id: "controller", kind: "SYSTEM", transport: "managed" },
  );
  const evidence = hash("new USER approval");
  const approved = {
    ...grant.authority,
    plan_revision: revision,
    plan_digest: proposal.digest,
    provenance: {
      kind: "USER" as const,
      actor_id: "USER",
      evidence_digest: evidence,
      parent_authority_digest: null,
    },
  };
  record = approvePlan(
    record,
    { ...approved, digest: k.authorityDigest(approved) },
    "approve-replan",
  );
  return record;
}
export async function unchangedHistoryFixture(
  amendIntermediate = false,
  finalAmendment = false,
  narrowing?: Partial<k.ExecutionRequirements>,
) {
  const narrow = narrowing !== undefined;
  const { root, kernelRoot } = await fixtureRoot("kernel-target-recovery-");
  const contract = {
    role: "EXECUTOR" as const,
    objective: "Recover blocked work",
    acceptance_criteria: ["Evidence is authentic"],
    verification_commands: [],
  };
  const documents = {
    intent: { objective: "Recover work", context: "Preserve approved target history" },
    contracts: { [String(hash(contract))]: contract },
  };
  const definition = {
    ...runtime("EXECUTING").definition,
    contract_digest: hash(contract),
    execution_requirements: {
      ...runtime("EXECUTING").definition.execution_requirements,
      ...(narrow ? { scope_roots: ["."] } : { resources: [] }),
    },
  };
  const other = { ...definition, id: "other" };
  const work_items = narrow ? [definition] : [definition, other];
  const plan = { ...aggregate().current_plan!, ...proposedPlan(1, work_items) };
  let parent = {
    ...authority,
    ...(narrow && { scope_roots: ["."] }),
    plan_digest: plan.digest,
    repository_identity: repo,
    provenance: { ...authority.provenance, actor_id: "USER" },
  };
  parent = { ...parent, digest: k.authorityDigest(parent) };
  let record = makeKernelRecord(
    parent.repository_identity,
    aggregate({
      state: "AWAITING_PLAN_APPROVAL",
      current_plan: plan,
      authority_lineage: [],
      intent_digest: hash(documents.intent),
      work_items: {
        kernel: { ...runtime("EXECUTING"), definition, claim_id: hash("target-claim") },
        ...(!narrow && {
          other: {
            ...runtime(amendIntermediate ? "READY" : "EXECUTING"),
            definition: other,
            attempt: amendIntermediate ? 0 : 1,
            claim_id: amendIntermediate ? null : hash("other-claim"),
          },
        }),
      },
    }),
    [],
    documents,
  );
  const user = { ...manualActor, capabilities: ["repository_write"] } as const;
  function apply(command: k.TaskCommand, mutationId: string, actor: k.KernelInput["actor"] = user) {
    record = reduceRecord(record, fixtureInput(record, command, mutationId, parent, actor));
  }
  record = approvePlan(record, parent, "initial-target-approval", user);
  async function stop(workItemId: string) {
    const item = record.aggregate.work_items[workItemId]!;
    const prior = narrow ? await delegatedOrder(record) : null;
    const orderId = prior?.work_order_id ?? hash(`stop-${workItemId}`);
    if (!orderId.startsWith("sha256:")) throw new Error("Invalid order digest");
    const result = {
      schema_version: 2,
      kind: "agent_semantic_result",
      work_order_id: orderId,
      status: "blocked",
      summary: "The prerequisite needs repair.",
      findings: [],
      uncertainty: [],
      blocker: { summary: "Repair the prerequisite." },
      canonical_binding:
        prior?.canonical_binding ??
        bindingFor(
          record.aggregate,
          workItemId,
          repo,
          parent.repository_fingerprint,
          parent.digest,
        ),
    };
    const command = {
      ...transitionCommand(record.aggregate, "block"),
      work_item_id: workItemId,
      claim_id: item.claim_id,
      semantic_result_digest: hash(result),
    };
    const directory = path.join(kernelRoot, "exchanges", record.aggregate.id, orderId.slice(7));
    await mkdir(directory, { recursive: true });
    const resultPath = path.join(directory, "received-result.json");
    const commandPath = path.join(directory, "semantic-stop-command.json");
    await writeJSON(resultPath, result);
    if (prior) await writeJSON(path.join(directory, "work-order.json"), prior);
    await writeJSON(commandPath, { command });
    apply(command, `semantic-stop:${orderId}`);
    return { orderId: orderId as k.Sha256Digest, result, resultPath, commandPath };
  }
  const target = await stop("kernel");
  if (narrow) {
    const state = { record };
    mockRuntime(root, state);
    await cmdWorkItemResume({} as never, {
      taskId: record.aggregate.id,
      workItemId: "kernel",
      stateDigest: record.digest,
      by: "USER",
      note: "Resolved prerequisite.",
    });
    record = state.record;
  }
  if (amendIntermediate) {
    const requirements = definition.execution_requirements;
    const amended = amendmentCommand(
      record.aggregate,
      narrow
        ? [
            {
              ...definition,
              execution_requirements: {
                ...requirements,
                scope_roots: ["src"],
                ...narrowing,
              },
            },
          ]
        : [...work_items, { ...other, id: "extra" }],
    );
    apply(
      {
        ...amended,
        work_contracts: documents.contracts,
        authority_delta_digest: narrow
          ? null
          : k.planScopeExpansionApprovalDigest({
              task_id: record.aggregate.id,
              current_plan_digest: plan.digest,
              amended_plan_digest: amended.amended_plan.digest,
              actor_id: "USER",
            }),
      },
      "target-preserving-amendment",
    );
    const current = record.aggregate.current_plan!;
    const contents = {
      ...parent,
      plan_revision: current.revision,
      plan_digest: current.digest,
      provenance: {
        ...parent.provenance,
        kind: "SYSTEM" as const,
        actor_id: "agentplane:kernel-controller",
        parent_authority_digest: parent.digest,
      },
    };
    const child: k.CanonicalAuthorityRecord = {
      authority: { ...contents, digest: k.authorityDigest(contents) },
      approval_mode: null,
      observation: {
        kind: "plan_amendment",
        previous_fingerprint: parent.repository_fingerprint,
        changed_paths: [],
        added_scope_roots: [],
        evidence_digest: hash("native target-preserving amendment"),
      },
    };
    record = reduceRecord(
      record,
      fixtureInput(
        record,
        { kind: "continue_authority", record: child },
        "target-preserving-continuation",
        parent,
        {
          id: "agentplane:kernel-controller",
          kind: "SYSTEM",
          transport: "host",
          capabilities: ["authority.observe"],
        },
      ),
    );
    parent = child.authority;
    if (narrow)
      record = claimAndBegin(record, "fresh-", parent, {
        id: "kernel",
        claim: hash("new-claim"),
        actor: user,
      });
    if (finalAmendment) return { record, kernelRoot, target, unrelated: target };
    record = claimAndBegin(record, "amended-other-", parent, {
      id: "other",
      claim: hash("other-claim"),
      actor: user,
    });
  }
  const unrelated = await stop("other");
  record = approveReplan(record, unrelated.result, unrelated.orderId, "other");
  parent = record.aggregate.authority_lineage!.at(-1)!.authority;
  apply(
    {
      ...transitionCommand(record.aggregate, "resume"),
      work_item_id: "other",
      claim_id: record.aggregate.work_items.other!.claim_id,
    },
    "other-resume",
  );
  record = claimAndBegin(record, "other-", parent, {
    id: "other",
    claim: hash("other-new-claim"),
    actor: user,
  });
  return { record, kernelRoot, target, unrelated };
}
function delegatedOrder(record: KernelRecord) {
  const parent = record.aggregate.authority_lineage!.at(-1)!.authority;
  const item = record.aggregate.work_items.kernel!;
  const delegated = {
    ...parent,
    ...item.definition.execution_requirements,
    work_item_id: "kernel",
    provenance: {
      ...parent.provenance,
      kind: "DELEGATED" as const,
      actor_id: "agentplane:kernel-controller",
      parent_authority_digest: parent.digest,
    },
  };
  return nativeOrder(record, { ...delegated, digest: k.authorityDigest(delegated) });
}
export async function narrowingFixture(changes: Partial<k.ExecutionRequirements> = {}) {
  const { record, kernelRoot, target } = await unchangedHistoryFixture(true, true, changes);
  const order = await delegatedOrder(record);
  const directory = path.join(
    kernelRoot,
    "exchanges",
    record.aggregate.id,
    order.work_order_id.slice(7),
  );
  return { record, target, order, directory, kernelRoot };
}
