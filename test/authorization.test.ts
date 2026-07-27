import assert from 'node:assert/strict';
import test from 'node:test';
import { canAccessOrg } from '../src/auth/authorization.js';

test('non-admin staff are limited to their own organization', () => {
  const agent = { orgId: 'org_a', role: 'agent' };

  assert.equal(canAccessOrg(agent, 'org_a'), true);
  assert.equal(canAccessOrg(agent, 'org_b'), false);
});

test('admins can access every organization', () => {
  const admin = { orgId: 'org_a', role: 'admin' };

  assert.equal(canAccessOrg(admin, 'org_a'), true);
  assert.equal(canAccessOrg(admin, 'org_b'), true);
});

test('unknown roles never gain cross-organization access', () => {
  const unknown = { orgId: 'org_a', role: 'owner' };

  assert.equal(canAccessOrg(unknown, 'org_b'), false);
});
