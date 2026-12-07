import { expect, it } from 'vitest';
import { encodePart } from '../prompt/requestSnapshotParts';
import { composeRequest, type CompositionRequest } from './contextCompositionPieces';

const messages: unknown[] = [
  { role: 'user', content: 'Why is the shadow pass black?\nIt started after the last change.' },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'Check the depth bias first.' },
      { type: 'toolCall', id: 'call-1', name: 'read_file', arguments: { path: 'shadow.hlsl' } },
    ],
  },
  { role: 'toolResult', toolCallId: 'call-1', toolName: 'read_file', content: [{ type: 'text', text: 'float bias;' }] },
  {
    role: 'user',
    content: [{ type: 'image', mimeType: 'image/png', byteLength: 4000, width: 64, height: 64 }],
    hostOrigin: 'tool-images',
  },
  { role: 'assistant', content: [{ type: 'text', text: 'The bias is never set.' }] },
];

function request(read: (message: unknown) => unknown, reportedInputTokens?: number): CompositionRequest {
  return {
    id: 'llm-call-1',
    modelId: 'gpt-test',
    segments: [],
    tools: [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object' } }],
    messages: messages.map((message) => ({ hash: encodePart(message).hash, read: () => read(message) })),
    facts: { deferredTools: [], delegates: [] },
    ...(reportedInputTokens !== undefined ? { reportedInputTokens } : {}),
  };
}

it('composes a request from kept message pieces exactly as from its messages, without reading them again', () => {
  const cold = composeRequest(request((message) => message));
  const warm = composeRequest(
    request(() => {
      throw new Error('a kept message is not read again');
    }),
  );
  expect(warm.categories).toEqual(cold.categories);
  expect([...warm.texts]).toEqual([...cold.texts]);
  expect(warm.categories.find((node) => node.category === 'conversation')?.children?.[0]?.children).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'conversation/m2', children: [expect.anything()] })]),
  );

  // Scaling to the provider's count works on fresh rows, never on the kept pieces.
  const calibrated = composeRequest(request((message) => message, 5_000));
  expect(calibrated.occupiedTokens).toBe(5_000);
  expect(composeRequest(request((message) => message)).categories).toEqual(cold.categories);
});

it('reports a request whose message the report cannot read as damaged, naming the request', () => {
  const broken = { role: 'user', content: 42 };
  expect(() =>
    composeRequest({
      ...request((message) => message),
      messages: [{ hash: encodePart(broken).hash, read: () => broken }],
    }),
  ).toThrow(expect.objectContaining({ code: 'STORAGE_CORRUPT', message: expect.stringContaining('llm-call-1') }));
});
