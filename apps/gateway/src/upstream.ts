import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Demo upstream microservice used by docker-compose, the seed data and the simulator.
 * It plays three services (orders, users, inventory) and echoes gateway metadata so
 * you can see what the gateway forwards.
 *
 *   GET  /orders, /orders/:id, POST /orders
 *   GET  /users, /users/:id
 *   GET  /inventory
 *   GET  /slow?ms=2000   delayed response (timeouts)
 *   GET  /error          500 (upstream error handling)
 */
const port = Number(process.env.UPSTREAM_PORT ?? 9000);

const ORDERS = Array.from({ length: 5 }, (_, i) => ({
  id: `ord_${1001 + i}`,
  status: ['pending', 'paid', 'shipped', 'delivered', 'refunded'][i],
  total: [49.99, 120.0, 15.5, 310.25, 89.9][i],
  currency: 'USD',
}));
const USERS = [
  { id: 'usr_1', name: 'Grace Hopper', plan: 'pro' },
  { id: 'usr_2', name: 'Alan Turing', plan: 'free' },
];
const INVENTORY = [
  { sku: 'KB-001', name: 'Mechanical keyboard', stock: 42 },
  { sku: 'MS-204', name: 'Wireless mouse', stock: 7 },
];

function send(res: ServerResponse, status: number, body: unknown, req: IncomingMessage) {
  res.writeHead(status, { 'content-type': 'application/json', 'x-upstream': 'demo' });
  res.end(
    JSON.stringify({
      data: body,
      meta: {
        tenant: req.headers['x-gateway-tenant'] ?? null,
        requestId: req.headers['x-request-id'] ?? null,
        servedAt: new Date().toISOString(),
      },
    }),
  );
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://upstream');
  const parts = url.pathname.split('/').filter(Boolean);
  let raw = '';
  req.on('data', (c: Buffer) => (raw += c.toString()));
  req.on('end', () => {
    const [resource, id] = parts;
    switch (resource) {
      case undefined:
      case 'health':
        return send(res, 200, { ok: true }, req);
      case 'orders':
        if (req.method === 'POST') {
          let input: unknown = null;
          try {
            input = raw ? JSON.parse(raw) : null;
          } catch {
            return send(res, 400, { error: 'invalid JSON' }, req);
          }
          return send(res, 201, { id: `ord_${Date.now()}`, status: 'pending', input }, req);
        }
        if (id) {
          const order = ORDERS.find((o) => o.id === id);
          return order ? send(res, 200, order, req) : send(res, 404, { error: 'order not found' }, req);
        }
        return send(res, 200, ORDERS, req);
      case 'users':
        if (id) {
          const user = USERS.find((u) => u.id === id);
          return user ? send(res, 200, user, req) : send(res, 404, { error: 'user not found' }, req);
        }
        return send(res, 200, USERS, req);
      case 'inventory':
        return send(res, 200, INVENTORY, req);
      case 'slow': {
        const ms = Math.min(30_000, Number(url.searchParams.get('ms') ?? 2000));
        setTimeout(() => send(res, 200, { delayedMs: ms }, req), ms);
        return;
      }
      case 'error':
        return send(res, 500, { error: 'simulated upstream failure' }, req);
      default:
        return send(res, 404, { error: 'not found' }, req);
    }
  });
});

server.listen(port, () => console.log(`demo upstream listening on :${port}`));
