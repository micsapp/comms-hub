import assert from 'node:assert/strict';
import test from 'node:test';
import { retrieve, shouldUseRecent } from '../src/ai/retrieval.js';
import type { ContentResult, ContentSource } from '../src/ai/content/types.js';

const movie: ContentResult = {
  id: '1602', kind: 'post', title: '周末电影分享:恶魔之口',
  url: 'https://fgoa.example/node/1602', excerpt: '电影简介', section: '电影分享',
};

function sourceFor(calls: { recent: number; search: string[] }): ContentSource {
  return {
    id: 'test', label: 'Test',
    config: { source: 'http', baseUrl: 'https://example.test', keyEnv: 'TEST_KEY', limit: 5 },
    phrases: {
      heading: 'Results: {query}', empty: 'No results: {query}', sectionLabel: '(section)', rules: [],
      carried: 'Previous', statsHeading: 'Stats: {query}', links: 'Links:',
    },
    async search(query) { calls.search.push(query); return [movie]; },
    async get() { return null; },
    async sections() { return []; },
    async recent() { calls.recent += 1; return [movie]; },
    async stats() { return null; },
    async health() { return { configured: true, healthy: true }; },
  };
}

test('latest movie uses chronological recent results instead of relevance search', async () => {
  const calls = { recent: 0, search: [] as string[] };
  const grounding = await retrieve(sourceFor(calls), 'show me latest movie');
  assert.equal(calls.recent, 1);
  assert.deepEqual(calls.search, []);
  assert.match(grounding?.block ?? '', /恶魔之口/);
});

test('an affirmative response continues a recent-post request', () => {
  assert.equal(shouldUseRecent('yes', 'Would you like the latest posts?'), true);
  assert.equal(shouldUseRecent('yes', 'Would you like help with registration?'), false);
});
