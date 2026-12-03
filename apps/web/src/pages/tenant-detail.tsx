import { AlertTriangle, ArrowLeft, KeyRound, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { TrafficChart } from '../components/traffic-chart';
import {
  AlgorithmBadge,
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  StatusBadge,
  td,
  th,
} from '../components/ui';
import { ApiError, api, type Plan, type TenantDetail } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, isPast, timeAgo } from '../lib/format';
import { useApi } from '../lib/hooks';

export function TenantDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const { data, loading, error, reload } = useApi<TenantDetail>(`/tenants/${id}`, { pollMs: 5000 });
  const plans = useApi<{ data: Plan[] }>('/plans');
  const [busy, setBusy] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, success: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(success);
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Request failed');
    } finally {
      setBusy(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-56 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <Card>
        <ErrorState message={error?.message ?? 'Tenant not found'} onRetry={() => void reload()} />
      </Card>
    );
  }

  const { tenant, keys } = data;
  const isOp = can('OPERATOR');
  const plan = tenant.plan;

  const createKey = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const days = Number(f.get('expiresInDays'));
    setBusy('create-key');
    try {
      const res = await api<{ secret: string }>(`/tenants/${tenant.id}/keys`, {
        method: 'POST',
        json: { name: f.get('name'), ...(days > 0 ? { expiresInDays: days } : {}) },
      });
      setKeyOpen(false);
      setSecret(res.secret);
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not create key');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Link to="/tenants" className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-4" /> Tenants
      </Link>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">{tenant.name}</h1>
            <StatusBadge status={tenant.status} />
          </div>
          <p className="mt-1 font-mono text-xs text-muted">
            {tenant.slug} · {tenant.id}
          </p>
        </div>
        {isOp && (
          <div className="flex flex-wrap gap-2">
            <Button
              loading={busy === 'reset'}
              onClick={() => void run('reset', () => api(`/tenants/${tenant.id}/reset-limits`, { method: 'POST', json: {} }), 'Rate-limit counters reset')}
            >
              <RotateCcw className="size-4" /> Reset limits
            </Button>
            <Button
              variant={tenant.status === 'ACTIVE' ? 'danger' : 'secondary'}
              loading={busy === 'status'}
              onClick={() =>
                void run(
                  'status',
                  () => api(`/tenants/${tenant.id}`, { method: 'PATCH', json: { status: tenant.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' } }),
                  tenant.status === 'ACTIVE' ? 'Tenant suspended: all its requests now get 403' : 'Tenant reactivated',
                )
              }
            >
              {tenant.status === 'ACTIVE' ? 'Suspend' : 'Reactivate'}
            </Button>
            {can('ADMIN') && (
              <Button
                variant="danger"
                loading={busy === 'delete'}
                onClick={async () => {
                  if (!window.confirm(`Delete “${tenant.name}” and revoke all its keys? This cannot be undone.`)) return;
                  setBusy('delete');
                  try {
                    await api(`/tenants/${tenant.id}`, { method: 'DELETE' });
                    toast.success('Tenant deleted');
                    navigate('/tenants');
                  } catch (err) {
                    toast.error(err instanceof ApiError ? err.message : 'Delete failed');
                    setBusy(null);
                  }
                }}
              >
                <Trash2 className="size-4" /> Delete
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader title="Rate-limit plan" description="Shared by every key of this tenant" />
          <div className="space-y-4 p-5">
            <div className="flex items-center gap-2">
              <span className="text-lg font-semibold">{plan.name}</span>
              <AlgorithmBadge algorithm={plan.algorithm} />
            </div>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-muted">Limit</dt>
                <dd className="font-medium tabular-nums">{plan.limit.toLocaleString()} requests</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Window</dt>
                <dd className="font-medium tabular-nums">{plan.windowSeconds}s</dd>
              </div>
              {plan.algorithm === 'TOKEN_BUCKET' && (
                <div>
                  <dt className="text-xs text-muted">Burst capacity</dt>
                  <dd className="font-medium tabular-nums">{(plan.burst ?? plan.limit).toLocaleString()}</dd>
                </div>
              )}
            </dl>
            {isOp && plans.data && (
              <Field label="Change plan" hint="Takes effect on the next request; current counters are reset.">
                <Select
                  className="w-full"
                  value={plan.id}
                  disabled={busy === 'plan'}
                  onChange={(e) => void run('plan', () => api(`/tenants/${tenant.id}`, { method: 'PATCH', json: { planId: e.target.value } }), 'Plan updated')}
                >
                  {plans.data.data.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.limit.toLocaleString()} / {p.windowSeconds}s
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader title="Traffic" description="Last 5 minutes, per second" />
          <div className="p-5">
            <TrafficChart series={data.series} height={240} width={680} />
          </div>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader
          title="API keys"
          description="Only a SHA-256 hash is stored. Keys are shown once, when created."
          action={
            isOp && (
              <Button size="sm" variant="primary" onClick={() => setKeyOpen(true)}>
                <Plus className="size-3.5" /> New key
              </Button>
            )
          }
        />
        {keys.length === 0 ? (
          <EmptyState icon={<KeyRound className="size-5" />} title="No API keys" description="Issue a key so this tenant can call the gateway." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="border-b border-border">
                <tr>
                  <th className={th}>Name</th>
                  <th className={th}>Key</th>
                  <th className={th}>Last used</th>
                  <th className={th}>Expires</th>
                  <th className={th}>Status</th>
                  {isOp && <th className={`${th} text-right`}>Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {keys.map((k) => {
                  const expired = isPast(k.expiresAt);
                  return (
                    <tr key={k.id}>
                      <td className={`${td} font-medium`}>{k.name}</td>
                      <td className={`${td} font-mono text-xs text-muted`}>{k.prefix}…</td>
                      <td className={`${td} text-muted`} title={formatDateTime(k.lastUsedAt)}>
                        {k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'never'}
                      </td>
                      <td className={`${td} text-muted`}>{k.expiresAt ? formatDateTime(k.expiresAt) : 'never'}</td>
                      <td className={td}>
                        {k.revokedAt ? <Badge tone="err">revoked</Badge> : expired ? <Badge tone="warn">expired</Badge> : <Badge tone="ok">active</Badge>}
                      </td>
                      {isOp && (
                        <td className={`${td} text-right`}>
                          {!k.revokedAt && (
                            <Button
                              size="sm"
                              variant="danger"
                              loading={busy === k.id}
                              onClick={() => {
                                if (!window.confirm(`Revoke “${k.name}”? Requests using it fail immediately on every gateway instance.`)) return;
                                void run(k.id, () => api(`/keys/${k.id}/revoke`, { method: 'POST', json: {} }), 'Key revoked');
                              }}
                            >
                              Revoke
                            </Button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Dialog open={keyOpen} onClose={() => setKeyOpen(false)} title="New API key">
        <form onSubmit={(e) => void createKey(e)} className="space-y-4">
          <Field label="Name">
            <Input name="name" required maxLength={100} placeholder="Production server" autoFocus />
          </Field>
          <Field label="Expires in (days)" hint="Leave empty for a key that never expires.">
            <Input name="expiresInDays" type="number" min={1} max={3650} placeholder="Never" />
          </Field>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setKeyOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy === 'create-key'}>
              Create key
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={secret !== null} onClose={() => setSecret(null)} title="Copy your API key now">
        <p className="flex items-start gap-2 rounded-lg bg-warn/10 p-3 text-sm text-warn">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          This is the only time the full key is shown. Store it in a secret manager.
        </p>
        <div className="flex items-center gap-1 rounded-lg border border-border bg-surface-2 py-1 pl-3 pr-1">
          <code className="flex-1 break-all font-mono text-xs">{secret}</code>
          {secret && <CopyButton value={secret} label="Copy API key" />}
        </div>
        <pre className="overflow-auto rounded-lg bg-surface-2 p-3 font-mono text-xs">{`curl -H "x-api-key: ${secret ?? ''}" \\\n  ${window.location.protocol}//${window.location.hostname}:8080/v1/orders`}</pre>
        <div className="flex justify-end">
          <Button variant="primary" onClick={() => setSecret(null)}>
            I’ve saved it
          </Button>
        </div>
      </Dialog>
    </>
  );
}
