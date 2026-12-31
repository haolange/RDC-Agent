/**
 * Messages between the tool_script host and its sandbox worker. The worker holds the model's code, so the host checks
 * everything it sends; the worker imports these types only and stays loadable from source with type stripping.
 */

import { z } from 'zod';

export const TOOL_SCRIPT_FAILURE_CODES = [
  'TOOL_SCRIPT_ERROR',
  'TOOL_SCRIPT_CPU_LIMIT',
  'TOOL_SCRIPT_MEMORY_LIMIT',
  'TOOL_SCRIPT_CALL_LIMIT',
  'TOOL_SCRIPT_RESULT_TOO_LARGE',
  'TOOL_SCRIPT_OUTPUT_LIMIT',
  'TOOL_SCRIPT_RUNTIME_FAILED',
] as const;

export type ToolScriptFailureCode = (typeof TOOL_SCRIPT_FAILURE_CODES)[number];

export const WorkerMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  /** The VM starts or stops executing; the host's backstop timer runs only in between. */
  z.strictObject({ type: z.literal('enter') }),
  z.strictObject({ type: z.literal('leave'), usedMs: z.number().nonnegative() }),
  z.strictObject({ type: z.literal('call'), id: z.number().int(), toolId: z.string(), argsJson: z.string() }),
  z.strictObject({ type: z.literal('print'), text: z.string() }),
  z.strictObject({
    type: z.literal('done'),
    returnJson: z.string().optional(),
    refusedCalls: z.number().int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal('failed'),
    code: z.enum(TOOL_SCRIPT_FAILURE_CODES),
    message: z.string(),
    /** Line in the model's code, when the failure points into it. */
    line: z.number().int().positive().optional(),
    refusedCalls: z.number().int().nonnegative(),
  }),
]);

export type WorkerMessage = z.infer<typeof WorkerMessageSchema>;

export type HostMessage =
  | {
      type: 'run';
      code: string;
      memoryBytes: number;
      cpuMs: number;
      maxCalls: number;
      maxOutputBytes: number;
    }
  /** `reply` is JSON: `{ ok: true, value }` or `{ ok: false, code, message }`. */
  | { type: 'settle'; id: number; reply: string };
