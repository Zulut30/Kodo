# Demo tasks

Each task is a real bug a reviewer should catch. Run them one at a time from a fresh copy (see README).

## 1. Pagination bug (main video)

```text
Bug report: GET /users?page=2&limit=10 returns users 21-23 instead of users 11-20, and GET /users without parameters returns an empty list. Fix listUsers in src/users.js. page is 1-based and defaults to 1; limit defaults to 10 and may be at most 50. Any other page or limit value (0, negative, fractional, non-numeric) must respond 400 with {"error":"invalid_pagination"}. Add tests.
```

What to look for: the plan names `src/users.js` and its tests, the worker runs in an isolated worktree, `npm test` runs, and the independent reviewer checks the 400 cases and the `limit` upper bound.

## 2. Race in the profile cache (GIF)

```text
Two concurrent requests for the same profile call the slow profile service twice. Fix createCache in src/profile-cache.js so concurrent gets for one key share a single load. A failed load must not be cached, and a delete() during an in-flight load must not let the stale result overwrite a newer value. Add tests.
```

What to look for: a plain agent usually fixes the deduplication only. The independent review is expected to flag the failure and delete() cases.
