import { expect, it } from 'vitest';
import { permissionReviewAuthority } from './PermissionReviewAuthority';

it('keeps explicit user intent, redacts credentials and withholds parent messages from delegated review', () => {
  const userMessages = ['Run the local report script in the project.', 'api_key=private-material'];
  const authority = permissionReviewAuthority({ userMessages, delegated: false });
  expect(authority).toContain(userMessages[0]);
  expect(authority).not.toContain('private-material');
  expect(permissionReviewAuthority({ userMessages, delegated: true })).toBe('{"delegated":true,"userMessages":[]}');
});
