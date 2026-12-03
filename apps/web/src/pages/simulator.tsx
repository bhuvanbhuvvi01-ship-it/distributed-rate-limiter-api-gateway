import { FlaskConical, KeyRound, Play } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { TrafficChart } from '../components/traffic-chart';
import { Button, Card, CardHeader, EmptyState, Field, Input, PageHeader, Select, Skeleton } from '../components/ui';
import { ApiError, api, type GatewayRoute, type SimulationResult, type TenantSummary } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';
import { useMetricsStream } from '../lib/stream';

export function SimulatorPage() {
  const { can } = useAuth();
  const tenants = useApi<{ data: TenantSummary[] }>('/tenants');
  const routes = useApi<{ data: GatewayRoute[] }>('/routes');
  const { data: live } = useMetricsStream(60);
  const [apiKey, setApiKey] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [running, setRunning] = useState(false);
  const [minting, setMinting] = useState(false);
  const [result, setResult] = useState<SimulationResult | null>(null);

  if (!can('OPERATOR')) {
    return (
      <Card>
        <EmptyState icon={<FlaskConical className="size-5" />} title="Operators only" description="The simulator sends real traffic, so it needs the operator role." />
      </Card>
    );
  }

  const activeTenants = tenants.data?.data.filter((t) => t.status === 'ACTIVE') ?? [];
  const selectedTenant = tenantId || activeTenants[0]?.id || '';
  const activeRoutes = routes.data?.data.filter((r) => r.isActive) ?? [];

  const mintKey = async () => {
    if (!selectedTenant) return;
    setMinting(true);
    try {
      const res = await api<{ secret: string }>(`/tenants/${selectedTenant}/keys`, {
        method: 'POST',
        json: { name: 'Simulator', expiresInDays: 1 },
      });
      setApiKey(res.secret);
      toast.success('Issued a 24-hour simulator key');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not issue key');
    } finally {
      setMinting(false);
    }
  };

  const run = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setRunning(true);
    setResult(null);
    try {
      const res = await api<SimulationResult>('/simulate', {
        method: 'POST',
        json: {
          apiKey,
          path: f.get('path'),
          method: f.get('method'),
          requests: Number(f.get('requests')),
          concurrency: Number(f.get('concurrency')),
        },
      });
      setResult(res);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Simulation failed');
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Traffic simulator"
        description="Fire a burst of real requests through key auth, the rate limiter and the upstream proxy, then watch throttling happen."
      />
      <div className="grid gap-6 lg:grid-cols-5">
        <Card className="lg:col-span-2">
          <CardHeader title="Scenario" />
          <form onSubmit={(e) => void run(e)} className="space-y-4 p-5">
            <Field label="Tenant">
              <div className="flex gap-2">
                <Select className="min-w-0 flex-1" value={selectedTenant} onChange={(e) => setTenantId(e.target.value)} aria-label="Tenant">
                  {activeTenants.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.plan.name})
                    </option>
                  ))}
                </Select>
                <Button type="button" onClick={() => void mintKey()} loading={minting} disabled={!selectedTenant}>
                  <KeyRound className="size-4" /> Issue key
                </Button>
              </div>
            </Field>
            <Field label="API key" hint="Issue a temporary key above, or paste one you already have.">
              <Input value={apiKey} onChange={(e) => setApiKey(e.target.value.trim())} required placeholder="gk_live_…" className="font-mono text-xs" />
            </Field>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Method">
                <Select name="method" className="w-full" defaultValue="GET">
                  {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </Select>
              </Field>
              <div className="col-span-2">
                <Field label="Path">
                  {routes.loading && !routes.data ? (
                    <Skeleton className="h-9 w-full" />
                  ) : (
                    <Select name="path" className="w-full font-mono">
                      {activeRoutes.map((r) => (
                        <option key={r.id} value={r.pathPrefix}>
                          {r.pathPrefix} {r.cost > 1 ? `(cost ${r.cost})` : ''}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Requests">
                <Input name="requests" type="number" min={1} max={500} defaultValue={60} required />
              </Field>
              <Field label="Concurrency">
                <Input name="concurrency" type="number" min={1} max={50} defaultValue={10} required />
              </Field>
            </div>
            <Button type="submit" variant="primary" className="w-full" loading={running} disabled={!apiKey || activeRoutes.length === 0}>
              <Play className="size-4" /> Run burst
            </Button>
          </form>
        </Card>

        <div className="space-y-6 lg:col-span-3">
          <Card>
            <CardHeader title="Result" />
            <div className="p-5">
              {!result ? (
                <p className="py-8 text-center text-sm text-muted">{running ? 'Sending requests…' : 'Run a burst to see how the plan responds.'}</p>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-3 text-center">
                    <div className="rounded-lg bg-ok/10 p-3">
                      <p className="text-2xl font-semibold tabular-nums text-ok">{result.allowed}</p>
                      <p className="text-xs text-muted">allowed</p>
                    </div>
                    <div className="rounded-lg bg-warn/10 p-3">
                      <p className="text-2xl font-semibold tabular-nums text-warn">{result.throttled}</p>
                      <p className="text-xs text-muted">throttled (429)</p>
                    </div>
                    <div className="rounded-lg bg-surface-2 p-3">
                      <p className="text-2xl font-semibold tabular-nums">{result.durationMs} ms</p>
                      <p className="text-xs text-muted">total time</p>
                    </div>
                  </div>
                  <div className="mt-4 flex h-3 overflow-hidden rounded-full bg-surface-2" aria-hidden>
                    <div className="bg-ok" style={{ width: `${(result.allowed / result.requests) * 100}%` }} />
                    <div className="bg-warn" style={{ width: `${(result.throttled / result.requests) * 100}%` }} />
                  </div>
                  <p className="mt-3 text-sm text-muted">
                    {result.firstThrottledRequest
                      ? `Throttling started at request #${result.firstThrottledRequest}.`
                      : 'No requests were throttled: the plan had enough headroom.'}{' '}
                    Status codes:{' '}
                    {Object.entries(result.statuses)
                      .map(([s, n]) => `${s} × ${n}`)
                      .join(', ')}
                  </p>
                </>
              )}
            </div>
          </Card>
          <Card>
            <CardHeader title="Live gateway traffic" description="Last 60 seconds" />
            <div className="p-5">{live ? <TrafficChart series={live.series} height={260} width={640} /> : <Skeleton className="h-44 w-full" />}</div>
          </Card>
        </div>
      </div>
    </>
  );
}
