import { createHash } from 'crypto';
import { redactSecretsDeep, type RedactionRecord } from '../../runtime/secretRedaction';

/** A part of a stored request: its redacted value, that value's JSON and the JSON's sha256, which names its file. */
export interface SnapshotPart {
  json: string;
  hash: string;
}

interface RedactedMessage {
  value: unknown;
  /** Paths relative to the message: `.content[0].text`, or `''` for the message itself. */
  redactions: RedactionRecord[];
}

/**
 * A turn's requests resend its history, the same message objects each time (history is not changed once appended),
 * so each message is redacted once and each redacted value encoded once.
 */
const redactedMessages = new WeakMap<object, RedactedMessage>();
const encodedParts = new WeakMap<object, SnapshotPart>();

function redactMessage(message: unknown): RedactedMessage {
  const cacheable = typeof message === 'object' && message !== null;
  const cached = cacheable ? redactedMessages.get(message) : undefined;
  if (cached) return cached;
  const redacted = redactSecretsDeep(message, '');
  if (cacheable) redactedMessages.set(message, redacted);
  return redacted;
}

/** The request's messages redacted, with each redaction's path from the request's `messages`. */
export function redactRequestMessages(messages: readonly unknown[]): {
  value: unknown[];
  redactions: RedactionRecord[];
} {
  const redacted = messages.map(redactMessage);
  return {
    value: redacted.map((message) => message.value),
    redactions: redacted.flatMap((message, index) =>
      message.redactions.map((record) => ({ ...record, path: `messages[${index}]${record.path}` })),
    ),
  };
}

/** A redacted value as it is stored. The same redacted object is encoded once. */
export function encodePart(value: unknown): SnapshotPart {
  const cacheable = typeof value === 'object' && value !== null;
  const cached = cacheable ? encodedParts.get(value) : undefined;
  if (cached) return cached;
  // Stored values are the JSON of redacted request parts; `undefined` has no JSON and is never one of them.
  const json = JSON.stringify(value) as string;
  const part = { json, hash: createHash('sha256').update(json).digest('hex') };
  if (cacheable) encodedParts.set(value, part);
  return part;
}
