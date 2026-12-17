/** Parsers for the plan list and plan detail responses. */

import type {
  ConformanceItem,
  PlanConformance,
  PlanEvent,
  PlanInterfaceReview,
  PlanProgress,
  PlanQuestion,
  PlanReport,
  PlansResponse,
  PlanSummary,
  PlanTaskDecision,
  PlanTaskResult,
  PlanTaskView,
  PlanView,
  SupervisorInstruction,
  SupervisorUsage,
} from "@/lib/plans";
import {
  bool,
  count,
  flag,
  isRecord,
  list,
  must,
  num,
  object,
  optionalList,
  or,
  response,
  section,
  str,
  tag,
  text,
} from "@/lib/parse";
import type { Parser, Shape } from "@/lib/parse";

const strings = list(str);

const summaryShape: Shape<PlanSummary> = {
  id: must(str),
  title: text,
  status: or(tag(), () => "draft"),
  createdBy: text,
  createdAt: count,
  updatedAt: count,
  progress: section<PlanProgress>({ total: count, done: count, settled: count }),
  paused: flag,
  supervisorState: or(tag(), () => "inactive"),
  openQuestions: count,
};

export const parsePlansResponse = response(
  object<PlansResponse>({ plans: list(object(summaryShape)) }),
);

const conformance = object<PlanConformance>({
  verdict: must(tag()),
  items: list(
    object<ConformanceItem>({
      requirement: must(str),
      status: or(tag(), () => "missing"),
      evidence: text,
    }),
  ),
  at: count,
  prUrl: str,
});

const interfaceReview = object<PlanInterfaceReview>({
  with: must(str),
  verdict: must(tag()),
  accepted: bool,
  items: list(
    object<PlanInterfaceReview["items"][number]>({
      producer: text,
      consumer: text,
      detail: text,
      evidence: text,
    }),
  ),
  at: count,
});

type Decision<K extends PlanTaskDecision["kind"]> = Extract<PlanTaskDecision, { kind: K }>;

const decisionShape = { eventId: must(num), at: count, reason: text };
const followUp = object<Decision<"follow_up">>({
  ...decisionShape,
  kind: () => "follow_up",
  localId: text,
  title: text,
});
const accepted = object<Decision<"accepted">>({ ...decisionShape, kind: () => "accepted" });
const amended = object<Decision<"contract_amended">>({
  ...decisionShape,
  kind: () => "contract_amended",
});

/** A decision of a kind this build does not know is left out. */
const decision: Parser<PlanTaskDecision | undefined> = (value) => {
  switch (isRecord(value) ? value.kind : undefined) {
    case "follow_up":
      return followUp(value);
    case "accepted":
      return accepted(value);
    case "contract_amended":
      return amended(value);
    default:
      return undefined;
  }
};

const task = object<PlanTaskView>({
  localId: must(str),
  title: text,
  repo: text,
  dependsOn: strings,
  dependencyMode: str,
  taskKey: str,
  status: or(tag(), () => "not_enqueued"),
  waitingReason: str,
  dependencyState: str,
  blockedBy: optionalList(str),
  conformance,
  interfaces: optionalList(interfaceReview),
  decisions: optionalList(decision),
  result: object<PlanTaskResult>({
    outcome: text,
    prUrl: str,
    prState: str,
    runId: num,
    error: str,
  }),
});

const supervisor = section<SupervisorUsage>({
  state: or(tag(), () => "inactive"),
  detail: str,
  since: num,
  until: num,
  busiestTask: object<NonNullable<SupervisorUsage["busiestTask"]>>({
    localId: must(str),
    turns: count,
  }),
  instructions: list(
    object<SupervisorInstruction>({
      id: must(num),
      actor: text,
      message: text,
      at: count,
      handledAt: num,
      reply: str,
    }),
  ),
  turns: count,
  maxTurns: count,
  personTurns: count,
  maxTurnsPerTask: count,
  maxAutoRetries: count,
  addedTasks: count,
  maxAddedTasks: count,
});

export const parsePlanView = response(
  object<PlanView>({
    ...summaryShape,
    goal: text,
    contract: text,
    pausedBy: str,
    supervisor,
    questions: list(
      object<PlanQuestion>({
        id: must(num),
        question: text,
        options: strings,
        status: or(tag(), () => "open"),
        answer: str,
        localId: str,
        askedBy: text,
        createdAt: count,
        answeredBy: str,
        answeredAt: num,
      }),
    ),
    warnings: strings,
    tasks: list(task),
    events: list(
      object<PlanEvent>({
        id: must(num),
        at: count,
        kind: text,
        actor: text,
        detail: or(
          (value) => (isRecord(value) ? value : undefined),
          () => ({}),
        ),
      }),
    ),
    report: object<PlanReport>({
      markdown: must(str),
      outcome: or(tag(), () => "completed"),
      createdAt: count,
    }),
  }),
);
