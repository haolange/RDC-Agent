import { writeChatSurface, ChatSurfaceRejected } from './chatSurface';
import type { AgentTool, AgentToolResult } from '../../agent-runtime/agent/AgentTool';

const failure = (text: string): AgentToolResult => ({ content: [{ type: 'text', text }], isError: true });

/**
 * `present_ui`: a small interface in the final answer, composed from the chat catalog and bound to the session's
 * records and tool results. Main checks and resolves the whole surface before storing it, and the answer shows it
 * where a paragraph holds only the returned link.
 */
export function createPresentUiTool(sessionId?: string | null): AgentTool {
  return {
    name: 'present_ui',
    label: 'Present UI',
    description:
      "Show a small interface in the final answer, composed as the surface-composition skill describes. The chat catalog is the visual_report surface of investigation_schema without heading, diagram, experiment, passGraph, resourceLifetime, shaderDiff and captureAlignment: at most 24 components nested at most 4 deep. In actions, ask sends a follow-up and openUsageReport opens this session's turn-by-turn usage. Every number, row and image is a binding into the session's records or tool results (a tool result binds directly as toolOutput, its session://tool-outputs URI, with a JSON pointer); main resolves each one and echoes it, and every problem comes back in one pass. Paste the returned link line as a paragraph of its own in the final answer, where the interface should stand.",
    parameters: {
      type: 'object',
      required: ['surface'],
      properties: {
        surface: {
          type: 'object',
          description: '{root, components}: components listed once each by id, layouts naming their children by id.',
        },
      },
    },
    permissionHint: 'session_mutation',
    spec: {
      isReadOnly: false,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'session',
      category: 'system',
      requiresApproval: false,
    },
    async execute(_id, args) {
      if (!sessionId) return failure('present_ui needs the conversation’s session');
      try {
        const { link, echo } = await writeChatSurface(sessionId, args.surface);
        const resolved = echo.map((line) => `\nresolved\t${line.path}\t${line.label}\t${line.value}\t${line.source}`);
        return {
          content: [
            {
              type: 'text',
              text: `Paste this line as a paragraph of its own in the final answer:\n[Interface](${link})${resolved.join('')}`,
            },
          ],
          details: { ok: true, link },
        };
      } catch (error) {
        if (error instanceof ChatSurfaceRejected) return failure(`surface rejected:\n${error.problems.join('\n')}`);
        throw error;
      }
    },
  };
}
