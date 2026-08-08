import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assistantActionForMessage,
  assistantActionsFromParams,
  DEFAULT_ASSISTANT_ACTIONS,
} from '../src/ai/actions.js';

test('assistant actions default for legacy params and match configured triggers', () => {
  const actions = assistantActionsFromParams('{"temperature":0.3}');
  assert.deepEqual(actions, DEFAULT_ASSISTANT_ACTIONS);
  assert.equal(assistantActionForMessage('  I WOULD LIKE TO REPORT AN ISSUE ', actions), 'reportIssue');
  assert.equal(assistantActionForMessage('Can you help me?', actions), null);
});

test('disabled actions do not escalate and malformed values fall back safely', () => {
  const actions = assistantActionsFromParams(JSON.stringify({ actions: {
    talkToHuman: { enabled: false, label: '', message: 42 },
    reportIssue: { enabled: true, label: 'Report a bug', message: 'Please open a ticket' },
  } }));
  assert.equal(actions.talkToHuman.enabled, false);
  assert.equal(actions.talkToHuman.label, 'Talk to a human');
  assert.equal(actions.talkToHuman.message, 'I would like to talk to a human please');
  assert.equal(assistantActionForMessage(actions.talkToHuman.message, actions), null);
  assert.equal(assistantActionForMessage('Please open a ticket', actions), 'reportIssue');
});
