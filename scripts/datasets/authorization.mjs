/**
 * The person's permission to use one session in a dataset: a file in that session's own directory, written only by the
 * `authorize` command. Without it a session is never read for export, and deleting it (`revoke`) withdraws the
 * permission for every later export. The application does not make `state/**` a tool's write target; approving a shell
 * command that runs `authorize` is still the person granting it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Rejection } from './reject.mjs';

export const USES = ['knowledge', 'benchmark', 'training'];
export const AUTHORIZATION_FILE = 'dataset-authorization.json';

const AuthorizationSchema = z
  .object({
    sessionId: z.string().min(1),
    uses: z.array(z.enum(USES)).min(1),
    grantedAt: z.string().min(1),
    problemClass: z.string().min(1).optional(),
  })
  .strict();

/** The stored mark, or null when none was made. A mark that cannot be read, or names another session, throws. */
export function readAuthorization(sessionDir) {
  const file = path.join(sessionDir, AUTHORIZATION_FILE);
  if (!fs.existsSync(file)) return null;
  let mark;
  try {
    mark = AuthorizationSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    throw new Rejection('invalid-authorization', `${file}: ${error.message}`);
  }
  if (mark.sessionId !== path.basename(sessionDir))
    throw new Rejection('invalid-authorization', `${file} was made for another session`);
  return mark;
}

export function authorize(sessionDir, uses, { problemClass, now = new Date() } = {}) {
  const existing = readAuthorization(sessionDir);
  const granted = new Set([...(existing?.uses ?? []), ...uses]);
  const mark = AuthorizationSchema.parse({
    sessionId: path.basename(sessionDir),
    uses: USES.filter((use) => granted.has(use)),
    grantedAt: now.toISOString(),
    problemClass: problemClass ?? existing?.problemClass,
  });
  fs.writeFileSync(path.join(sessionDir, AUTHORIZATION_FILE), `${JSON.stringify(mark, null, 2)}\n`);
  return mark;
}

/** Withdraws the named uses, or all of them; the mark is removed once no use is left. */
export function revoke(sessionDir, uses = USES) {
  const file = path.join(sessionDir, AUTHORIZATION_FILE);
  // An unreadable mark still has to be removable.
  let mark = null;
  try {
    mark = readAuthorization(sessionDir);
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
  }
  const left = mark?.uses.filter((use) => !uses.includes(use)) ?? [];
  if (!left.length) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, `${JSON.stringify({ ...mark, uses: left }, null, 2)}\n`);
  return left;
}
