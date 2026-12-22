import { artifactPage, type SessionArtifactPageOptions } from '../sessions/artifacts/sessionArtifactPage';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** The two steps of a page read in one call: the checked load, then the page over what it returned. */
export const readArtifactPage = (
  resolver: Pick<SessionArtifactResolver, 'loadSync'>,
  sessionId: string | null | undefined,
  uri: string,
  options: SessionArtifactPageOptions & { expectedHash?: string } = {},
) => artifactPage(resolver.loadSync(sessionId, uri, options), options);
