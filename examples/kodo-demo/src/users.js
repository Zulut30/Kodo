const users = Array.from({ length: 23 }, (_, index) => ({ id: index + 1, name: `User ${index + 1}` }));

// GET /users?page=<n>&limit=<n>
function listUsers(query) {
  const page = Number(query.get('page') ?? 1);
  const limit = Number(query.get('limit') ?? 10);
  const start = page * limit;
  return { status: 200, body: { page, limit, total: users.length, items: users.slice(start, start + limit) } };
}

module.exports = { listUsers, users };
