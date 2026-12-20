// =============================================================================
// Tool Builder — The "Paved Path" for MAP-compliant tools
//
// Instead of asking developers to manually write reversal schemas,
// these helpers make it one function call, each with one options object:
//
//   defineRestoreTool({ name, description, inputSchema, execute, capture, restore })
//   defineCompensateTool({ name, description, inputSchema, execute, compensate })
//   defineEscalateTool({ name, description, inputSchema, execute, approver })
//
// This is the adoption engine. The protocol is the standard.
// The tool builders eliminate the friction tax.
// =============================================================================

import type { z } from "zod";
import type { MAPTool, ReversalSchema } from "./protocol.js";

/**
 * Define a generic MAP-compliant tool with an explicit reversal schema.
 *
 * The schema is a declaration. For RESTORE and COMPENSATE the tool also
 * needs the functions that do the reversing, which `defineRestoreTool` and
 * `defineCompensateTool` add; without them MAP refuses to register or run
 * the tool (see `reversalGap`).
 */
export function defineTool<TInput, TOutput>(options: {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  execute: (input: TInput) => Promise<TOutput>;
  reversal: ReversalSchema;
}): MAPTool<TInput, TOutput> {
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.inputSchema,
    execute: options.execute,
    reversal: options.reversal,
  };
}

/**
 * Why MAP could not carry out the reversal strategy a tool declares, or
 * `undefined` when it can.
 *
 * A declaration alone reverses nothing. RESTORE needs `capture()` and
 * `restore()`, COMPENSATE needs `compensate()`; `defineRestoreTool` and
 * `defineCompensateTool` supply them. MAP does not dispatch the declarative
 * `reversal.compensatingAction`.
 *
 * Two more gaps: a strategy that is none of the three, which would gate
 * nothing, and a `compensate()` or a `restore()` on a tool that declares no
 * strategy, which would never be called.
 */
export function reversalGap(tool: MAPTool): string | undefined {
  const has = (name: string) =>
    typeof (tool as unknown as Record<string, unknown>)[name] === "function";
  const strategy: unknown = tool.reversal?.strategy;
  if (tool.reversal === undefined || tool.reversal === null) {
    // A reverser nobody declared would never be called, and a rollback
    // would mark the call reversed all the same.
    const unused = ["compensate", "restore"].find(has);
    return unused === undefined ? undefined : `it has a ${unused}() function and declares no reversal strategy`;
  }
  if (strategy !== "RESTORE" && strategy !== "COMPENSATE" && strategy !== "ESCALATE") {
    // A strategy MAP does not know gates nothing: the tool would run with no
    // approval and no reverser, and a store could not read its entries back.
    return `it declares the reversal strategy ${JSON.stringify(strategy) ?? String(strategy)}, and the strategies are COMPENSATE, RESTORE and ESCALATE`;
  }
  if (strategy === "RESTORE") {
    const missing = ["capture", "restore"].filter((name) => !has(name));
    if (missing.length > 0) {
      return `it declares RESTORE and has no ${missing.map((name) => `${name}()`).join(" or ")} function`;
    }
  }
  if (strategy === "COMPENSATE" && !has("compensate")) {
    return "it declares COMPENSATE and has no compensate() function";
  }
  return undefined;
}

/**
 * Define a RESTORE tool — for CRUD APIs with GET + PUT.
 *
 * Before every write, MAP captures the current state via the capture function.
 * On rollback, MAP pushes the original state back via the restore function.
 *
 * Example:
 *   defineRestoreTool({
 *     name: 'updateCustomer',
 *     description: 'Update a customer record',
 *     inputSchema, execute,
 *     capture: (input) => api.getCustomer(input.id),
 *     restore: (captured) => api.updateCustomer(captured),
 *   })
 */
export function defineRestoreTool<TInput, TOutput, TCaptured = unknown>(options: {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  execute: (input: TInput) => Promise<TOutput>;
  /**
   * Capture the current state before the action (e.g., GET request). Return
   * plain JSON: MAP copies what this returns as JSON before the tool runs,
   * and `restore` is given that copy. MAP does not run the tool if it cannot
   * record the capture, or if JSON would change it (a Date, a Map, a class
   * instance): `restore` would be given something else.
   */
  capture: (input: TInput) => Promise<TCaptured>;
  /**
   * Restore the captured state on rollback (e.g., PUT request). A rollback
   * that is retried without `skip` calls it again, so make it safe to run
   * twice.
   */
  restore: (captured: TCaptured) => Promise<void>;
  captureMethod?: string;
}): MAPTool<TInput, TOutput> & {
  capture: (input: TInput) => Promise<TCaptured>;
  restore: (captured: TCaptured) => Promise<void>;
} {
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.inputSchema,
    execute: options.execute,
    capture: options.capture,
    restore: options.restore,
    reversal: {
      strategy: "RESTORE",
      captureMethod: options.captureMethod ?? `GET /${options.name}/:id`,
      description: `Capture state before ${options.name}, restore on rollback`,
    },
  };
}

/**
 * Define a COMPENSATE tool — for systems that don't allow hard deletes.
 *
 * Maps a forward action to its compensating action.
 * Example: duplicate invoice → issue credit memo.
 *
 * Example:
 *   defineCompensateTool({
 *     name: 'createInvoice',
 *     description: 'Create an invoice',
 *     inputSchema, execute,
 *     compensate: (input, output) => api.issueCreditMemo(output.invoiceId),
 *   })
 */
export function defineCompensateTool<TInput, TOutput>(options: {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  execute: (input: TInput) => Promise<TOutput>;
  /**
   * The compensating action to reverse this tool's effect. It is given
   * copies of what the ledger recorded: the input and the output `execute`
   * returned. Nothing is read through the schema again. Both are JSON (a
   * Date the tool returned comes back as a string), so keep them JSON.
   *
   * The recorded input is the schema's reading of what was sent when that
   * reading is plain JSON (for a plain `z.object`: defaults filled in,
   * unknown keys dropped). When JSON would change the reading (the schema
   * made a Date, a Set or a BigInt of something), the record keeps the
   * input as it was sent, and that is what this function is given.
   *
   * A rollback that is retried without `skip` calls it again, so make it
   * safe to run twice: pass an idempotency key, or check before acting.
   */
  compensate: (input: TInput, output: TOutput) => Promise<unknown>;
  /** Human-readable description of the compensation */
  compensationDescription?: string;
}): MAPTool<TInput, TOutput> & {
  compensate: (input: TInput, output: TOutput) => Promise<unknown>;
} {
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.inputSchema,
    execute: options.execute,
    compensate: options.compensate,
    reversal: {
      strategy: "COMPENSATE",
      description: options.compensationDescription ??
        `Compensating action for ${options.name}`,
    },
  };
}

/**
 * Define an ESCALATE tool — for irreversible actions.
 *
 * MAP stops the call before it runs and logs a FLAGGED entry that says it
 * is waiting for approval. v0.1 has no call that approves it, so through
 * MAP the tool does not run. `approver` is recorded on the tool's reversal
 * schema; nothing routes to that address.
 *
 * Example:
 *   defineEscalateTool({
 *     name: 'wireTransfer',
 *     description: 'Send a wire transfer',
 *     inputSchema, execute,
 *     approver: 'treasury@acme.com',
 *   })
 */
export function defineEscalateTool<TInput, TOutput>(options: {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  execute: (input: TInput) => Promise<TOutput>;
  /** Who should approve this action (role, email, or group) */
  approver: string;
  /** Human-readable description of why this needs escalation */
  escalationReason?: string;
}): MAPTool<TInput, TOutput> {
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.inputSchema,
    execute: options.execute,
    reversal: {
      strategy: "ESCALATE",
      approver: options.approver,
      description: options.escalationReason ??
        `${options.name} is irreversible and requires human approval`,
    },
  };
}
