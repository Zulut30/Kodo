const test = require('node:test');
const assert = require('node:assert/strict');
const { createCache } = require('../src/profile-cache.js');

const slow = value => new Promise(resolve => setTimeout(() => resolve(value), 10));

test('caches a loaded profile', async () => {
  let calls = 0;
  const cache = createCache(async id => {
    calls++;
    return slow({ id });
  });
  await cache.get('ann');
  await cache.get('ann');
  assert.equal(calls, 1);
});
