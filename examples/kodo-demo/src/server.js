const http = require('node:http');
const { listUsers } = require('./users.js');

function route(request) {
  const url = new URL(request.url, 'http://localhost');
  if (request.method === 'GET' && url.pathname === '/users') return listUsers(url.searchParams);
  return { status: 404, body: { error: 'not_found' } };
}

const server = http.createServer((request, response) => {
  const { status, body } = route(request);
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
});

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, () => console.log(`kodo-demo listening on http://localhost:${port}`));
}

module.exports = { route, server };
