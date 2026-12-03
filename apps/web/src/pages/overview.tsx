import clsx from 'clsx';
import { Activity, Ban, Gauge, ShieldX, Timer, Zap } from 'lucide-react';
import { Link } from 'react-router';
import { TrafficChart } from '../components/traffic-chart';
import { Card, CardHeader, EmptyState, PageHeader, Skeleton, StatusBadge, td, th } from '../components/ui';
import { formatNumber } from '../lib/format';
import { useMetricsStream } from '../lib/stream';

export function OverviewPage() {
  const { data, status } = useMetricsStream(120);
  const t = data?.totals;

  const tiles = [
    { label: 'Requests / sec', value: formatNumber(t?.currentRps), icon: Zap },
    { label: 'Last minute', value: formatNumber(t?.requestsLastMinute), icon: Activity },
    { label: 'Allowed', value: formatNumber(t?.allowed), icon: Gauge, tone: 'text-ok' },
    { label: 'Throttled (429)', value: formatNumber(t?.throttled), icon: Ban, tone: t?.throttled ? 'text-warn' : undefined },
    { label: 'Throttle rate', value: t ? `${t.throttleRate}%` : '—', icon: ShieldX },
    { label: 'Avg upstream latency', value: t?.avgLatencyMs != null ? `${t.avgLatencyMs} ms` : '—', icon: Timer },
  ];

  const maxTenant = Math.max(1, ...(data?.topTenants.map((x) => x.allowed + x.throttled) ?? [1]));

  return (
    <>
      <PageHeader
        title="Live traffic"
        description="Every request through the gateway, aggregated per second across all replicas."
        action={
          <span className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1 text-xs text-muted" role="status">
            <span className={clsx('size-2 rounded-full', status === 'live' ? 'animate-pulse bg-ok' : 'bg-warn')} />
            {status === 'live' ? 'Live' : status === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {tiles.map(({ label, value, icon: Icon, tone }) => (
          <Card key={label} className="p-4">
            <div className="flex items-center justify-between text-muted">
              <span className="text-xs">{label}</span>
              <Icon className={clsx('size-4', tone)} />
            </div>
            {!t ? <Skeleton className="mt-3 h-7 w-16" /> : <p className={clsx('mt-2 text-2xl font-semibold tabular-nums', tone)}>{value}</p>}
          </Card>
        ))}
      </div>

      <Card className="mt-6">
        <CardHeader title="Requests per second" description="Last 2 minutes, stacked by outcome." />
        <div className="p-5">{data ? <TrafficChart series={data.series} /> : <Skeleton className="h-56 w-full" />}</div>
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <Card className="lg:col-span-2">
          <CardHeader title="Top tenants" description="Last 60 seconds" />
          {!data ? (
            <div className="space-y-3 p-5">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </div>
          ) : data.topTenants.length === 0 ? (
            <EmptyState
              icon={<Activity className="size-5" />}
              title="No traffic yet"
              description="Send requests with an API key, or open the simulator to generate a burst."
              action={
                <Link to="/simulator" className="text-sm font-medium text-accent hover:underline">
                  Open simulator →
                </Link>
              }
            />
          ) : (
            <ul className="space-y-4 p-5">
              {data.topTenants.map((tenant) => (
                <li key={tenant.id}>
                  <div className="mb-1 flex justify-between text-sm">
                    <Link to={`/tenants/${tenant.id}`} className="font-medium hover:text-accent">
                      {tenant.name}
                    </Link>
                    <span className="tabular-nums text-muted">
                      {tenant.allowed} ok · <span className={tenant.throttled ? 'text-warn' : ''}>{tenant.throttled} throttled</span>
                    </span>
                  </div>
                  <div className="flex h-2 overflow-hidden rounded-full bg-surface-2">
                    <div className="bg-ok" style={{ width: `${(tenant.allowed / maxTenant) * 100}%` }} />
                    <div className="bg-warn" style={{ width: `${(tenant.throttled / maxTenant) * 100}%` }} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="lg:col-span-3">
          <CardHeader title="Request feed" description="Most recent requests, newest first" />
          {!data ? (
            <div className="space-y-3 p-5">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-5 w-full" />
              ))}
            </div>
          ) : data.recent.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted">Waiting for the first request…</p>
          ) : (
            <div className="max-h-96 overflow-auto">
              <table className="w-full">
                <thead className="sticky top-0 border-b border-border bg-surface">
                  <tr>
                    <th className={th}>Request</th>
                    <th className={th}>Tenant</th>
                    <th className={th}>Outcome</th>
                    <th className={`${th} text-right`}>Latency</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.recent.map((r) => (
                    <tr key={r.id}>
                      <td className={`${td} font-mono text-xs`}>
                        <span className="text-muted">{r.method}</span> {r.path}{' '}
                        <span className={r.status >= 400 ? 'text-err' : 'text-ok'}>{r.status}</span>
                      </td>
                      <td className={`${td} text-muted`}>{r.tenantName ?? '—'}</td>
                      <td className={td}>
                        <StatusBadge status={r.outcome} />
                      </td>
                      <td className={`${td} text-right tabular-nums text-muted`}>{Math.round(r.latencyMs)} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
