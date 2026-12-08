/**
 * What a plan operation is, independent of the surface that exposes it. Each
 * operation is defined once (`plan-operations.ts`) with its name, texts, input
 * and output schemas, hints, error codes and handler; the MCP plan tools and the
 * `devintern worker plans` subcommands are generated from those definitions.
 * Nothing here knows about the MCP SDK or the CLI.
 */

import { z } from "zod";

import type { ErrorCode, StepSubject } from "../cli/error-codes";

/** What a handler works against, supplied by the surface that calls it. */
export interface PlanOperationContext {
  /** Workspace home. */
  workspaceDir: string;
  /** Environment read for `DEVINTERN_RUN_ID`. */
  env: NodeJS.ProcessEnv;
  /** Who answers and instructions are recorded as. */
  answerActor: string;
  /**
   * Whether `[mcp] allow_direct_delegation` gates enqueueing. True for a
   * connected agent, false for the workspace operator's own shell.
   */
  enforcesDelegationPolicy: boolean;
  /** Aborted when the caller gives up on a long wait. */
  signal?: AbortSignal;
  /** How often a wait re-reads the plan (default 1 s). */
  waitPollIntervalMs?: number;
  /**
   * Report progress of a wait of `totalSeconds` until the returned function
   * is called. Absent when the surface has nowhere to report it.
   */
  startProgress?: (totalSeconds: number) => () => void;
}

/** What calling an operation may do. */
export interface PlanOperationHints {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
}

/** Hints of an operation that only reads state. */
export const READS: PlanOperationHints = { readOnly: true, destructive: false, idempotent: true };

/** Hints of an operation that changes state without destroying anything. */
export const WRITES: PlanOperationHints = {
  readOnly: false,
  destructive: false,
  idempotent: false,
};

/** What a handler knows about a refusal that the input alone does not say. */
export type PlanRefusal = Pick<StepSubject, "missing" | "refusedBy">;

/** A refusal the caller can branch on; anything else a handler throws is a bug or an I/O fault. */
export class PlanOperationError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly subject: PlanRefusal = {},
  ) {
    super(message);
    this.name = "PlanOperationError";
  }
}

/** What the next steps of a failed operation refer to, the same on every surface. */
export function planStepSubject(
  input: Record<string, unknown>,
  error: PlanOperationError,
): StepSubject {
  return {
    missing: "plan",
    ...(typeof input.planId === "string" ? { planId: input.planId } : {}),
    ...error.subject,
  };
}

/** One plan operation, as every surface sees it. */
export interface PlanOperation {
  /** MCP tool name. */
  name: string;
  title: string;
  description: string;
  /** Input fields. The caller parses against them (defaults included) before `handler`. */
  inputShape: z.ZodRawShape;
  /** Shape of a successful result. */
  output: z.ZodObject;
  hints: PlanOperationHints;
  /** Every code `handler` can raise. */
  errorCodes: readonly ErrorCode[];
  /**
   * @returns A JSON-serializable document
   * @throws {PlanOperationError} With one of `errorCodes`
   */
  handler(input: Record<string, unknown>, context: PlanOperationContext): Promise<object>;
}

/** Raise one of the operation's declared error codes. */
type Fail<Code extends ErrorCode> = (code: Code, message: string, subject?: PlanRefusal) => never;

/**
 * Define an operation with its input typed from `inputShape`, and with `fail`
 * limited to `errorCodes`, so the declared list cannot fall behind the handler.
 */
export function definePlanOperation<
  Shape extends z.ZodRawShape,
  const Code extends ErrorCode,
>(definition: {
  name: string;
  title: string;
  description: string;
  inputShape: Shape;
  output: z.ZodObject;
  hints: PlanOperationHints;
  errorCodes: readonly Code[];
  run: (
    input: z.output<z.ZodObject<Shape>>,
    context: PlanOperationContext,
    fail: Fail<NoInfer<Code>>,
  ) => object | Promise<object>;
}): PlanOperation {
  const { run, ...described } = definition;
  const fail: Fail<Code> = (code, message, subject) => {
    throw new PlanOperationError(code, message, subject);
  };
  return {
    ...described,
    handler: async (input, context) => run(input as z.output<z.ZodObject<Shape>>, context, fail),
  };
}
