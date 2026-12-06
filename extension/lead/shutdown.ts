import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StopOwnedAgentsResult } from "../agent-controller.ts";
import {
  describeStartupInventoryProblems,
  type reconcileCoordinatorStartup,
} from "../coordinator-startup.ts";
import type { registerLeadRuntime } from "../lead-runtime.ts";
import type { acquireCoordinatorAdmission } from "../lock.ts";
import { requireHerdrManagerPlacement } from "../supervision.ts";
import type {
  IncompatibleStaff,
  CoordinatorStartupInventory,
  CoordinatorStartupRecord,
  CoordinatorStartAttempt,
  ManagerDescriptor,
  ManagerLease,
  ProjectAssignment,
} from "../supervision.ts";
import type { WorktreeGroupScope } from "../herdr.ts";
import { formatStatusCounts } from "../presentation.ts";
import type { CoordinatorStopTarget } from "./project.ts";

type Runtime = ReturnType<typeof registerLeadRuntime>;
type Reports = NonNullable<Runtime["supervisionUiRuntime"]>["directReports"];
type Staff = Awaited<ReturnType<Reports>>[number];
type Role = "chief" | "manager" | "lead";
type Identity = {
  role: Role;
  session: string;
  generation: string;
  manager?: ManagerDescriptor;
  managerLease?: ManagerLease;
};
type Request =
  | { kind: "human_descendants" }
  | { kind: "chief_descendants" }
  | { kind: "chief_target"; target: string }
  | { kind: "chief_all" };
export type ShutdownIssue = { role: string; session: string; reason: string };
type AgentOutcome = {
  ownerSessionId: string;
  complete: boolean;
  closed: number;
  continuityProofs: number;
  summary: string;
};
type Outcome = {
  status: "complete" | "partial" | "blocked" | "shutdown_requested" | "changed";
  stopped: Array<{ role: string; session: string }>;
  remaining: ShutdownIssue[];
  agents: AgentOutcome[];
  reason?: string;
  chief?: string;
};
type Admission = ReturnType<typeof acquireCoordinatorAdmission>;
type StartupLeadTarget = CoordinatorStopTarget & { presenceClaimId?: string };
type ClaimedStartup = Extract<CoordinatorStartAttempt, { phase: "claimed" }>;
type Host = {
  controller(): NonNullable<Runtime["controller"]>;
  project(): NonNullable<Runtime["projectRuntime"]>;
  reports: Reports;
  identity(ctx: ExtensionContext): Promise<Identity>;
  assertChief(ctx: ExtensionContext): Promise<void>;
  admission(): Admission;
  startupRecords(): CoordinatorStartupInventory;
  reconcileStartup(
    ctx: ExtensionContext,
    record: CoordinatorStartupRecord,
    options: Parameters<typeof reconcileCoordinatorStartup>[3],
  ): ReturnType<typeof reconcileCoordinatorStartup>;
  verifyStartupReady(
    ctx: ExtensionContext,
    record: ClaimedStartup,
    target: StartupLeadTarget,
  ): Promise<boolean>;
  reconcileReadyManagerLaunch?(
    ctx: ExtensionContext,
    target: CoordinatorStopTarget,
    settle: boolean,
    revalidate?: () => Promise<unknown>,
  ): Promise<boolean>;
  managerLaunches(): { complete: boolean; sessions: Iterable<string> };
  projectGroup(ctx: ExtensionContext, workspace: string): Promise<WorktreeGroupScope>;
  resolveTarget(ctx: ExtensionContext, target: string): { role: string; sessionId: string };
};

type Candidate = {
  presenceClaimId?: string;
  instanceId?: string;
  workspaceId?: string;
  paneId?: string;
  tabId?: string;
  compatibility?: string;
};
function exactTarget(
  role: CoordinatorStopTarget["role"],
  sessionId: string,
  item: Candidate,
): CoordinatorStopTarget {
  const { instanceId, workspaceId, paneId, tabId } = item;
  const exactId = (id: unknown): id is string => typeof id === "string" && id.length !== 0;
  if (
    !exactId(sessionId) ||
    !exactId(instanceId) ||
    !exactId(workspaceId) ||
    !exactId(paneId) ||
    !exactId(tabId) ||
    item.compatibility
  )
    throw new Error("Coordinator identity is incomplete or incompatible");
  return { role, sessionId, instanceId, workspaceId, paneId, tabId };
}
const sameTarget = (a: CoordinatorStopTarget, b: CoordinatorStopTarget) =>
  a.role === b.role &&
  a.sessionId === b.sessionId &&
  a.instanceId === b.instanceId &&
  a.workspaceId === b.workspaceId &&
  a.paneId === b.paneId &&
  a.tabId === b.tabId;

// Compare execution identity and supervision, not presentation fields such as status or labels.
function coordinatorScope(reports: readonly Staff[]): string {
  return JSON.stringify(
    reports
      .map((report) =>
        JSON.stringify(
          report.role === "lead"
            ? [
                exactTarget("lead", report.lead, report),
                report.presenceClaimId,
                report.relationship,
                report.branch,
              ]
            : [
                exactTarget("manager", report.session, report),
                (report.leads ?? [])
                  .map((child) =>
                    JSON.stringify([
                      exactTarget("lead", child.session, child),
                      child.presenceClaimId,
                      child.branch,
                    ]),
                  )
                  .sort(),
              ],
        ),
      )
      .sort(),
  );
}

export function createHierarchyShutdown(host: Host) {
  let active = false;
  let rootBlocked = false;
  let pending: Admission | undefined;

  const authorize = async (ctx: ExtensionContext, request: Request, expected?: Identity) => {
    ctx.signal?.throwIfAborted();
    const identity = await host.identity(ctx);
    if (request.kind !== "human_descendants" || identity.role === "chief") {
      if (identity.role !== "chief") throw new Error("Chief authority required");
      await host.assertChief(ctx);
    }
    if (
      expected &&
      (identity.session !== expected.session ||
        identity.role !== expected.role ||
        identity.generation !== expected.generation ||
        identity.managerLease !== expected.managerLease)
    )
      throw new Error("Initiating session or role changed");
    return identity;
  };

  const inventory = async (
    ctx: ExtensionContext,
    identity: Identity,
    execution?: {
      admission: Admission;
      revalidate: () => Promise<unknown>;
      confirmedScope?: string;
      targets?: readonly CoordinatorStopTarget[];
      ready: Map<string, () => Promise<boolean>>;
    },
  ) => {
    const unresolved: ShutdownIssue[] = [];
    if (identity.role === "lead") return { reports: [] as Staff[], unresolved };
    const { records, problems } = host.startupRecords();
    if (problems.length) throw new Error(describeStartupInventoryProblems(problems));
    const observeGroup = async () => {
      if (!identity.manager) return undefined;
      const group = await host.projectGroup(
        ctx,
        requireHerdrManagerPlacement(identity.manager).workspaceId,
      );
      if (
        group.repoKey !== identity.manager.repoKey ||
        group.primaryWorkspaceId !== requireHerdrManagerPlacement(identity.manager).workspaceId
      )
        throw new Error("Manager workspace is not the assigned project");
      return group;
    };
    const group = await observeGroup();
    const incompatible: IncompatibleStaff[] = [];
    const reports = await host.reports(ctx, undefined, undefined, incompatible, {
      group,
      shutdown: unresolved,
    });
    const candidates: Array<{ role: "lead" | "manager"; session: string; report: Candidate }> = [];
    for (const report of reports) {
      if (report.role === "lead") candidates.push({ role: "lead", session: report.lead, report });
      else {
        candidates.push({ role: "manager", session: report.session, report });
        for (const lead of report.leads ?? [])
          candidates.push({ role: "lead", session: lead.session, report: lead });
      }
    }
    if (
      execution?.confirmedScope !== undefined &&
      coordinatorScope(reports) !== execution.confirmedScope
    )
      throw new Error("The confirmed staff scope changed; review the current hierarchy");
    const maySettle = (target: CoordinatorStopTarget | undefined) =>
      !execution?.targets || (target && execution.targets.some((item) => sameTarget(item, target)));
    const guardedManagerLaunches = new Set<string>();
    if (identity.role === "chief") {
      const launches = host.managerLaunches();
      if (!launches.complete)
        unresolved.push({
          role: "manager",
          session: "unknown",
          reason: "Unsettled Manager launches could not be fully verified",
        });
      for (const session of launches.sessions) {
        guardedManagerLaunches.add(session);
        const matching = candidates.filter(
          (item) => item.role === "manager" && item.session === session,
        );
        const target =
          matching.length === 1 ? exactTarget("manager", session, matching[0]!.report) : undefined;
        const settlement = maySettle(target) ? execution : undefined;
        if (
          !target ||
          !(await host.reconcileReadyManagerLaunch?.(
            ctx,
            target,
            !!settlement,
            settlement?.revalidate,
          ))
        ) {
          unresolved.push({
            role: "manager",
            session,
            reason: "An exact Manager start or recovery remains unsettled",
          });
        }
      }
    }
    for (const record of records) {
      if (record.role === "manager" || record.role === undefined) {
        // Manager reservations are Chief's responsibility, even in historical records.
        if (identity.role !== "chief" || guardedManagerLaunches.has(record.sessionId)) continue;
        unresolved.push({
          role: "manager",
          session: record.sessionId,
          reason: "Manager startup requires repository-scoped launch reconciliation",
        });
        continue;
      }
      const outsideGroup = (scope: WorktreeGroupScope) => {
        const keys = [record.assignmentRepoKey, record.canonicalRepoKey].filter(Boolean);
        return (
          keys.length > 0 &&
          keys.every(
            (key) => key !== scope.repoKey && key !== identity.manager?.canonicalRepoKey,
          ) &&
          (!record.workspaceId || !scope.workspaceIds.includes(record.workspaceId)) &&
          !candidates.some(({ session }) => session === record.sessionId)
        );
      };
      if (group && outsideGroup(group)) continue;
      const matching = candidates.filter(
        ({ role, session, report }) =>
          role === "lead" &&
          session === record.sessionId &&
          report.workspaceId === record.workspaceId &&
          report.paneId === record.paneId &&
          report.tabId === record.tabId,
      );
      const report = matching.length === 1 ? matching[0]!.report : undefined;
      const target = report && {
        ...exactTarget("lead", record.sessionId, report),
        presenceClaimId: report.presenceClaimId,
      };
      const verifyReady =
        target && ((attempt: ClaimedStartup) => host.verifyStartupReady(ctx, attempt, target));
      const result = await host.reconcileStartup(
        ctx,
        record,
        execution && maySettle(target)
          ? {
              mode: "settle",
              verifyReady,
              admission: execution.admission.claim,
              revalidate: async () => {
                await execution.revalidate();
                const currentGroup = await observeGroup();
                if (currentGroup && outsideGroup(currentGroup))
                  throw new Error("Startup record is no longer in the Manager project scope");
              },
            }
          : { mode: "preview", verifyReady },
      );
      if (
        result.status === "ready" &&
        execution &&
        record.version === 2 &&
        record.phase === "claimed" &&
        verifyReady
      )
        execution.ready.set(record.sessionId, () => verifyReady(record));
      if (result.status !== "unresolved") continue;
      unresolved.push({ role: record.role, session: record.sessionId, reason: result.reason });
    }
    for (const item of incompatible)
      unresolved.push({
        role: item.role,
        session: item.session,
        reason: item.reason ?? "Incompatible execution",
      });
    return { reports, unresolved };
  };
  const owned = (ctx: ExtensionContext) =>
    host.controller().agentSnapshotView(ctx, { kind: "root" }, ctx.signal, true);
  const humanRequest = { kind: "human_descendants" } as const;
  const preview = async (ctx: ExtensionContext) => {
    const signal = host.controller().sessionSignal();
    const operation = { ...ctx, signal };
    const identity = await authorize(operation, humanRequest);
    const agents = await owned(operation);
    let scope: Awaited<ReturnType<typeof inventory>>;
    try {
      scope = await inventory(operation, identity);
    } catch (error) {
      scope = {
        reports: [],
        unresolved: [{ role: "staff", session: "unknown", reason: String(error) }],
      };
    }
    const coordinatorCount = scope.reports.reduce(
      (n, report) => n + 1 + (report.role === "manager" ? (report.leads?.length ?? 0) : 0),
      0,
    );
    const agentCount =
      agents.visible.length + scope.reports.reduce((n, report) => n + report.agentCounts.total, 0);
    const unresolved = scope.unresolved.length > 0 || agents.stateIssues.length > 0;
    return {
      identity,
      signal,
      coordinatorCount,
      agentCount,
      agentCounts: formatStatusCounts(agents.visible.map(({ listed }) => listed)),
      unresolved,
      empty: !coordinatorCount && !agentCount && !unresolved,
    };
  };

  const execute = async (
    original: ExtensionContext & { abort?: () => void },
    request: Request,
    signal?: AbortSignal,
    expected?: Identity,
    verifyEmpty = false,
  ): Promise<Outcome> => {
    const ctx = { ...original, signal };
    const stopped: Outcome["stopped"] = [];
    const remaining: ShutdownIssue[] = [];
    const agents = new Map<string, AgentOutcome>();
    let outcome: Outcome | undefined;
    const finish = (status: Outcome["status"], reason?: string): Outcome =>
      (outcome = {
        status,
        stopped,
        remaining,
        agents: [...agents.values()],
        ...(reason ? { reason } : {}),
      });
    const incomplete = (reason?: string) =>
      finish(
        stopped.length || [...agents.values()].some(({ closed }) => closed) ? "partial" : "blocked",
        reason,
      );
    if (active || pending) return incomplete("Hierarchy shutdown is already in progress");
    active = true;
    const broad = request.kind === "chief_descendants" || request.kind === "chief_all";
    rootBlocked = request.kind === "human_descendants";
    let admission: Admission | undefined;
    let attempted = false;
    function releaseAdmission() {
      try {
        if (pending !== admission) admission?.release();
      } catch (error) {
        if (!outcome) throw error;
        remaining.push({
          role: "staff",
          session: original.sessionManager.getSessionId(),
          reason: `Could not release Coordinator admission: ${String(error)}`,
        });
        outcome.status =
          stopped.length || [...agents.values()].some(({ closed }) => closed)
            ? "partial"
            : "blocked";
      }
    }
    try {
      const identity = await authorize(ctx, request, expected);
      const verify = () => authorize(ctx, request, identity);
      if (request.kind === "human_descendants" && !verifyEmpty) original.abort?.();
      const selected =
        request.kind === "chief_target" ? host.resolveTarget(ctx, request.target) : undefined;
      const matchesSelected = (report: Staff) =>
        report.role === selected?.role &&
        (report.role === "manager" ? report.session : report.lead) === selected.sessionId;
      let confirmed:
        | {
            target: CoordinatorStopTarget;
            presenceClaimId?: string;
            children?: Array<{ target: CoordinatorStopTarget; presenceClaimId?: string }>;
          }
        | undefined;
      let confirmedScope: string | undefined;
      if (broad || selected) {
        if (!ctx.hasUI)
          return incomplete(
            selected
              ? "Targeted shutdown requires interactive confirmation"
              : "Hierarchy shutdown requires interactive confirmation",
          );
        const preview = await inventory(ctx, identity);
        if (preview.unresolved.length) {
          remaining.push(...preview.unresolved);
          return incomplete("Supervision discovery is incomplete; no descendant was stopped");
        }
        let confirmation: string;
        if (request.kind === "chief_target") {
          const matches = preview.reports.filter(matchesSelected);
          const report = matches[0];
          if (matches.length !== 1 || !report || !selected)
            return incomplete("Target is not a currently verified Chief direct report");
          confirmed = {
            target: exactTarget(report.role, selected.sessionId, report),
            presenceClaimId: report.role === "lead" ? report.presenceClaimId : undefined,
            children:
              report.role === "manager"
                ? (report.leads ?? []).map((child) => ({
                    target: exactTarget("lead", child.session, child),
                    presenceClaimId: child.presenceClaimId,
                  }))
                : undefined,
          };
          confirmation =
            `Stop ${report.role === "manager" ? "Manager" : "Lead"} ${JSON.stringify(request.target)}` +
            (confirmed.children?.length
              ? ` and its ${confirmed.children.length} supervised Lead(s)`
              : "") +
            ", including their owned Agents?";
        } else {
          confirmedScope = coordinatorScope(preview.reports);
          const count = preview.reports.reduce(
            (n, report) => n + 1 + (report.role === "manager" ? (report.leads?.length ?? 0) : 0),
            0,
          );
          confirmation =
            (request.kind === "chief_all"
              ? "Stop all Chief-supervised staff and then request Chief shutdown?"
              : "Stop all Chief-supervised staff while keeping Chief open?") +
            ` This includes ${count} Coordinator(s), their owned Agent trees, and Chief's owned Agent tree.`;
        }
        if (
          !(await ctx.ui.confirm(
            "Stop supervised hierarchy?",
            confirmation + " Active work or pending results may be discarded.",
            { signal },
          ))
        )
          return incomplete(
            selected
              ? "Targeted shutdown was not confirmed"
              : "Hierarchy shutdown was not confirmed",
          );
        if (broad) rootBlocked = true;
        if (request.kind === "chief_target" && selected) {
          const binding = host.resolveTarget(ctx, request.target);
          if (binding.role !== selected.role || binding.sessionId !== selected.sessionId)
            return incomplete("The confirmed staff target binding changed; rediscover the target");
        }
      }
      if (identity.role !== "lead") admission = host.admission();
      await verify();
      const startupReady = new Map<string, () => Promise<boolean>>();
      const initial = await inventory(
        ctx,
        identity,
        !verifyEmpty && admission
          ? {
              admission,
              revalidate: verify,
              confirmedScope,
              ready: startupReady,
              targets: confirmed && [
                confirmed.target,
                ...(confirmed.children ?? []).map(({ target }) => target),
              ],
            }
          : undefined,
      );
      if (initial.unresolved.length) {
        remaining.push(...initial.unresolved);
        return incomplete("Supervision discovery is incomplete; no descendant was stopped");
      }
      const root = host.controller();
      const ownTree = async () => {
        const workspace = root.workspaceId();
        return root.withQuiescedTree(
          ctx,
          identity.session,
          workspace,
          async (locks) => {
            await verify();
            if (verifyEmpty) {
              const fresh = await owned(ctx);
              if (fresh.stateIssues.length)
                throw new Error("Owned Agent mailbox state is unresolved; stop not verified");
              return fresh.visible.length ? finish("changed") : finish("complete");
            }
            attempted = true;
            const result = await root.stopOwnedAgentsForSession(
              ctx,
              identity.session,
              workspace,
              signal,
              locks,
            );
            observe(identity.session)(result, 0);
            let proofs = 0;
            try {
              proofs = await host.project().persistStopClosures(ctx, result.closures ?? []);
            } catch {
              // Proof persistence is independent of process settlement.
            }
            observe(identity.session)(result, proofs);
            if (!result.complete)
              remaining.push({
                role: `${identity.role}-agent`,
                session: identity.session,
                reason: result.summary,
              });
          },
          signal,
        );
      };
      if (verifyEmpty) {
        if (initial.reports.length) return finish("changed");
        return (await ownTree())!;
      }
      function observe(ownerSessionId: string) {
        return (result: StopOwnedAgentsResult, continuityProofs: number) => {
          agents.set(ownerSessionId, {
            ownerSessionId,
            continuityProofs,
            complete: result.complete,
            closed: result.closures?.length ?? 0,
            summary: result.summary,
          });
        };
      }
      const current = async () => {
        await verify();
        const latest = await inventory(ctx, identity);
        if (latest.unresolved.length) {
          remaining.push(...latest.unresolved);
          throw new Error("Supervision observation became incomplete");
        }
        return latest.reports;
      };
      const stop = async (
        target: CoordinatorStopTarget,
        revalidate: () => Promise<void>,
        assignment?: Pick<ProjectAssignment, "branch" | "id" | "repoKey">,
      ) => {
        attempted = true;
        const ready = startupReady.get(target.sessionId);
        // Only the retained generation proof is safe inside Herdr's workspace
        // lock. Inventory revalidation can itself take that lock for absence.
        const guardStop =
          ready &&
          (async () => {
            if (!(await ready())) throw new Error("Startup Lead generation changed before stop");
          });
        const verifyTarget = async () => {
          await revalidate();
          await guardStop?.();
        };
        if (assignment)
          await host
            .project()
            .stop(
              target.sessionId,
              ctx,
              signal,
              assignment,
              target,
              observe(target.sessionId),
              verifyTarget,
              guardStop,
            );
        else
          await host
            .project()
            .stopCoordinatorExecution(
              target,
              ctx,
              verifyTarget,
              signal,
              observe(target.sessionId),
              guardStop,
            );
        stopped.push({ role: target.role, session: target.sessionId });
      };
      const failTarget = (role: string, session: string, error: unknown) =>
        remaining.push({ role, session, reason: String(error) });
      const reports = selected ? initial.reports.filter(matchesSelected) : initial.reports;
      if (selected) {
        const [report] = reports;
        if (
          reports.length !== 1 ||
          !report ||
          !confirmed ||
          !sameTarget(confirmed.target, exactTarget(report.role, selected.sessionId, report)) ||
          (report.role === "lead" && report.presenceClaimId !== confirmed.presenceClaimId)
        )
          return incomplete("The confirmed direct report changed; rediscover the target");
      }
      for (const report of reports) {
        if (report.role === "lead") {
          try {
            const target = exactTarget("lead", report.lead, report);
            const assigned = identity.role === "manager" && report.relationship === "assigned";
            if (assigned && (!identity.manager || !report.branch))
              throw new Error("Assigned Lead has no verified project branch");
            await stop(
              target,
              async () => {
                const match = (await current()).find(
                  (item) =>
                    item.role === "lead" &&
                    item.lead === report.lead &&
                    item.relationship === report.relationship &&
                    item.presenceClaimId === report.presenceClaimId &&
                    (!assigned || item.branch === report.branch),
                );
                if (!match || !sameTarget(target, exactTarget("lead", report.lead, match)))
                  throw new Error("Lead is no longer a verified direct report");
              },
              assigned
                ? { branch: report.branch!, id: report.lead, repoKey: identity.manager!.repoKey }
                : undefined,
            );
          } catch (error) {
            failTarget("lead", report.lead, error);
          }
          continue;
        }
        try {
          const target = exactTarget("manager", report.session, report);
          const manager = async () => {
            const match = (await current()).find(
              (item) => item.role === "manager" && item.session === report.session,
            );
            if (
              !match ||
              match.role !== "manager" ||
              !sameTarget(target, exactTarget("manager", report.session, match))
            )
              throw new Error("Manager is no longer a verified direct report");
            return match;
          };
          // For a broad tool request, only traverse children in the revalidated scope.
          const children = (broad ? report : await manager()).leads ?? [];
          const confirmedChildren = confirmed?.children;
          if (
            confirmedChildren &&
            (children.length !== confirmedChildren.length ||
              confirmedChildren.some(
                ({ target, presenceClaimId }) =>
                  children.filter(
                    (child) =>
                      child.session === target.sessionId &&
                      child.presenceClaimId === presenceClaimId &&
                      sameTarget(target, exactTarget("lead", child.session, child)),
                  ).length !== 1,
              ))
          )
            throw new Error("The confirmed Manager subtree changed; rediscover the target");
          const outcome = await stopCoordinatorChildrenFirst(
            children,
            async (child) => {
              const lead = exactTarget("lead", child.session, child);
              await stop(lead, async () => {
                const match = (await manager()).leads?.find(
                  (item) =>
                    item.session === child.session &&
                    item.presenceClaimId === child.presenceClaimId &&
                    (!broad || item.branch === child.branch),
                );
                if (!match || !sameTarget(lead, exactTarget("lead", child.session, match)))
                  throw new Error("Lead is no longer a verified Manager report");
              });
            },
            () =>
              stop(target, async () => {
                if ((await manager()).leads?.length) throw new Error("Supervised Leads remain");
              }),
          );
          for (const child of outcome.failedChildren)
            failTarget("lead", child.child.session, child.reason);
          if (outcome.failedChildren.length)
            failTarget(
              "manager",
              report.session,
              "Manager preserved because required Lead subtrees did not settle",
            );
          else if (outcome.ownerError) failTarget("manager", report.session, outcome.ownerError);
        } catch (error) {
          failTarget("manager", report.session, error);
        }
      }
      if (!selected) {
        try {
          await ownTree();
        } catch (error) {
          failTarget(`${identity.role}-agent`, identity.session, error);
        }
      }
      await verify();
      const final = await inventory(ctx, identity);
      remaining.push(...final.unresolved);
      for (const report of final.reports) {
        const session = report.role === "manager" ? report.session : report.lead;
        if (!selected || matchesSelected(report))
          failTarget(report.role, session, "Execution remains in the selected scope");
      }
      if (remaining.length)
        return incomplete(attempted ? "Unverified stop effects may have occurred" : undefined);
      if (request.kind === "chief_all") {
        pending = admission;
        try {
          ctx.shutdown();
        } catch (error) {
          pending = undefined;
          throw error;
        }
        return {
          ...finish("shutdown_requested"),
          chief: "graceful exit requested; external process exit not observed",
        };
      }
      return finish("complete");
    } catch (error) {
      return incomplete(
        `${String(error)}${attempted ? "; unverified stop effects may have occurred" : ""}`,
      );
    } finally {
      try {
        releaseAdmission();
      } finally {
        active = false;
        rootBlocked = false;
      }
    }
  };

  return {
    preview,
    execute,
    blocksRootAgents: () => rootBlocked || pending !== undefined,
    releasePendingAdmission() {
      const lease = pending;
      pending = undefined;
      try {
        lease?.release();
      } catch {
        // A subsequent process can recover the exact expired claim.
      }
    },
  };
}

export function formatShutdownOutcome(outcome: Outcome, role: Role): string {
  const lines: string[] = [];
  for (const kind of ["manager", "lead"]) {
    const count = outcome.stopped.filter((item) => item.role === kind).length;
    if (count)
      lines.push(
        `Stopped ${count} ${kind === "lead" ? "Lead" : "Manager"}${count === 1 ? "" : "s"}`,
      );
  }
  for (const agent of outcome.agents) {
    if (agent.closed || !agent.complete || role === "lead") lines.push(agent.summary);
    if (agent.closed)
      lines.push(
        `Continuity proof saved for ${agent.continuityProofs} stopped Agent${agent.continuityProofs === 1 ? "" : "s"}; unavailable for ${agent.closed - agent.continuityProofs}.`,
      );
  }
  if (outcome.status === "complete" && !lines.length)
    lines.push(role === "lead" ? "No owned agents running." : "No supervised execution running.");
  if (outcome.status === "partial" || outcome.status === "blocked")
    lines.push(`Hierarchy stop ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : "."}`);
  for (const item of outcome.remaining) lines.push(`${item.role} ${item.session}: ${item.reason}`);
  if (role !== "lead")
    lines.push(`${role === "chief" ? "Chief" : "Manager"} remains open. Project work preserved.`);
  return lines.join("\n");
}
export async function stopCoordinatorChildrenFirst<T>(
  children: readonly T[],
  stopChild: (child: T) => Promise<void>,
  stopOwner: () => Promise<void>,
): Promise<{
  failedChildren: Array<{ child: T; reason: string }>;
  ownerError?: string;
}> {
  const failedChildren: Array<{ child: T; reason: string }> = [];
  for (const child of children) {
    try {
      await stopChild(child);
    } catch (error) {
      failedChildren.push({ child, reason: String(error) });
    }
  }
  if (failedChildren.length) return { failedChildren };
  try {
    await stopOwner();
    return { failedChildren };
  } catch (error) {
    return { failedChildren, ownerError: String(error) };
  }
}
