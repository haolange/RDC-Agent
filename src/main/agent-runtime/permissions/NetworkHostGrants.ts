/**
 * NetworkHostGrants — the hosts a user let a session reach from an approval card, for the rest of that session.
 *
 * A tool whose network destination comes from an argument asks once per host in the modes that ask the user. The card
 * says the approval covers the host for the session, and later calls to that host are allowed. A child execution's
 * approval belongs to the session it was delegated from. Memory only: a restart asks again.
 */

import { getDelegatedInteractionOwner } from '../interactions/DelegatedInteractionOwner';
import type { AgentTool } from '../agent/AgentTool';

const grants = new Map<string, Set<string>>();

/** The session an approval is answered for: a child execution's approvals belong to the session that delegated it. */
function grantSession(sessionId: string): string {
  return getDelegatedInteractionOwner(sessionId)?.ownerSessionId ?? sessionId;
}

/** The host a call's destination argument names, lowercased; null when the tool chooses no destination or it is no URL. */
export function networkHostOf(tool: Pick<AgentTool, 'effects'>, args: Record<string, unknown>): string | null {
  const argument = tool.effects?.network?.url;
  const value = argument ? args[argument] : undefined;
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function grantedNetworkHosts(sessionId: string | null | undefined): ReadonlySet<string> {
  return (sessionId && grants.get(grantSession(sessionId))) || new Set();
}

export function grantNetworkHost(sessionId: string, host: string): void {
  const session = grantSession(sessionId);
  const hosts = grants.get(session) ?? new Set<string>();
  hosts.add(host);
  grants.set(session, hosts);
}
