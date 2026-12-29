import assert from 'node:assert/strict';
import { test } from 'node:test';
import { journey } from './journey.mjs';

test('the isolated release supports both initiator roles and survives a lost reply', { timeout: 90_000 }, () => {
  const result = journey();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.roles, 2);
  assert.ok(result.http && result.mcp && result.recovered && result.refusals && result.expired);
});
