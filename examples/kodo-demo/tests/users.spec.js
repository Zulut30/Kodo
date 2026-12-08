const test = require('node:test');
const assert = require('node:assert/strict');
const { listUsers } = require('../src/users.js');

test('the default request returns 23 users in total', () => {
  assert.equal(listUsers(new URLSearchParams()).body.total, 23);
});
