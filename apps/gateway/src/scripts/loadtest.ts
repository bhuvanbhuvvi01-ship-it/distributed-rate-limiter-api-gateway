/**
 * Minimal HTTP load generator for watching the limiter from outside the gateway.
 *
 *   npm run loadtest -- <api-key> [path=/v1/orders] [rps=20] [seconds=30]
 *
 * Prints a per-second summary of allowed vs throttled responses.
 */
const [apiKey, path = '/v1/orders', rpsArg = '20', secondsArg = '30'] = process.argv.slice(2);
if (!apiKey) {
  console.error('Usage: npm run loadtest -- <api-key> [path] [rps] [seconds]');
  process.exit(1);
}
const base = (process.env.GATEWAY_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const rps = Math.max(1, Number(rpsArg));
const seconds = Math.max(1, Number(secondsArg));

let tick: Record<number, number> = {};
const totals: Record<number, number> = {};

const fire = async () => {
  try {
    const res = await fetch(`${base}${path}`, { headers: { 'x-api-key': apiKey } });
    await res.arrayBuffer();
    tick[res.status] = (tick[res.status] ?? 0) + 1;
    totals[res.status] = (totals[res.status] ?? 0) + 1;
  } catch {
    tick[0] = (tick[0] ?? 0) + 1;
  }
};

console.log(`→ ${rps} req/s to ${base}${path} for ${seconds}s`);
const sender = setInterval(() => void fire(), 1000 / rps);
let elapsed = 0;
const reporter = setInterval(() => {
  elapsed++;
  const line = Object.entries(tick)
    .map(([s, n]) => `${s === '0' ? 'network-error' : s}:${n}`)
    .join('  ');
  console.log(`[${String(elapsed).padStart(3)}s] ${line || '(no responses)'}`);
  tick = {};
  if (elapsed >= seconds) {
    clearInterval(sender);
    clearInterval(reporter);
    setTimeout(() => {
      console.log('Totals:', totals);
      process.exit(0);
    }, 500);
  }
}, 1000);
