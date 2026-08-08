import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assistantLanguageFromParams,
  languageForConversation,
  languageInstruction,
} from '../src/ai/language.js';

test('language settings support visitor switching and fixed modes', () => {
  const switching = assistantLanguageFromParams(JSON.stringify({ language: {
    mode: 'switch', defaultLanguage: 'zh',
  } }));
  assert.equal(languageForConversation(switching, undefined), 'zh');
  assert.equal(languageForConversation(switching, 'en'), 'en');

  const fixed = assistantLanguageFromParams(JSON.stringify({ language: { mode: 'en' } }));
  assert.equal(languageForConversation(fixed, 'zh'), 'en');
  assert.match(languageInstruction('zh'), /简体中文/);
  assert.match(languageInstruction('en'), /English/);
});

test('legacy assistants receive safe language defaults', () => {
  const settings = assistantLanguageFromParams('{"temperature":0.3}');
  assert.deepEqual(settings, { mode: 'switch', defaultLanguage: 'en' });
});
