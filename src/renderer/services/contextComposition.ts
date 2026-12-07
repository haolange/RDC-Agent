import type {
  ContextComposition,
  ContextCompositionRequest,
  ContextNodeTextPage,
  ContextNodeTextRequest,
} from '@shared/types/contextComposition';
import type { ElectronAPI } from '@shared/types/electron';

/** What one stored request carried, item by item; null when the session no longer exists or has sent no request. */
export async function readContextComposition(
  api: ElectronAPI | undefined,
  request: ContextCompositionRequest,
): Promise<ContextComposition | null> {
  if (!api) throw new Error('workflow:getContextComposition is unavailable');
  return api.workflow.getContextComposition(request);
}

/** One page of a composition row's full text; null when the request or the row no longer exists. */
export async function readContextNodeText(
  api: ElectronAPI | undefined,
  request: ContextNodeTextRequest,
): Promise<ContextNodeTextPage | null> {
  if (!api) throw new Error('workflow:getContextNodeText is unavailable');
  return api.workflow.getContextNodeText(request);
}
