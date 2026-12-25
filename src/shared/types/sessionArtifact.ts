/**
 * The `session://` scheme the renderer recognizes. Main owns path resolution and access checks in
 * src/main/sessions/artifacts/sessionArtifactContract.ts.
 */

export const SESSION_ARTIFACT_SCHEME = 'session://';

export function isSessionArtifactUri(value: string): boolean {
  return value.startsWith(SESSION_ARTIFACT_SCHEME);
}

const TOOL_IMAGE_URI = /^session:\/\/tool-outputs\/(?:[a-f0-9]{24}-)?image-([a-f0-9]{64})\.[a-z]+$/u;

export function isToolImageUri(uri: string): boolean {
  return TOOL_IMAGE_URI.test(uri);
}

/** The SHA-256 a content-addressed tool image's file name carries; null for anything that is not a tool image. */
export function toolImageUriHash(uri: string): string | null {
  return TOOL_IMAGE_URI.exec(uri)?.[1] ?? null;
}
