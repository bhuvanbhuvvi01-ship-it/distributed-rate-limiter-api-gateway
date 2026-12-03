import { Pencil, Plus, Route as RouteIcon, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Badge, Button, Card, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, TableSkeleton, td, th } from '../components/ui';
import { ApiError, api, type GatewayRoute } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';

export function RoutesPage() {
  const { can } = useAuth();
  const { data, loading, error, reload } = useApi<{ data: GatewayRoute[] }>('/routes');
  const [editing, setEditing] = useState<GatewayRoute | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const isOp = can('OPERATOR');

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      name: f.get('name'),
      pathPrefix: f.get('pathPrefix'),
      upstreamUrl: f.get('upstreamUrl'),
      stripPrefix: f.get('stripPrefix') === 'on',
      cost: Number(f.get('cost')),
      timeoutMs: Number(f.get('timeoutMs')),
    };
    setSaving(true);
    try {
      if (editing === 'new') await api('/routes', { method: 'POST', json: body });
      else if (editing) await api(`/routes/${editing.id}`, { method: 'PATCH', json: body });
      toast.success(editing === 'new' ? 'Route created' : 'Route updated');
      setEditing(null);
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not save route');
    } finally {
      setSaving(false);
    }
  };

  const mutate = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn();
      toast.success(msg);
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Request failed');
    }
  };

  const current = editing && editing !== 'new' ? editing : undefined;
  const rows = data?.data ?? [];

  return (
    <>
      <PageHeader
        title="Routes"
        description="Public path prefixes and the upstream services they forward to. The longest matching prefix wins."
        action={
          isOp && (
            <Button variant="primary" onClick={() => setEditing('new')}>
              <Plus className="size-4" /> New route
            </Button>
          )
        }
      />
      <Card>
        {loading && !data ? (
          <TableSkeleton />
        ) : error ? (
          <ErrorState message={error.message} onRetry={() => void reload()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<RouteIcon className="size-5" />} title="No routes" description="Add a route to start proxying traffic to an upstream service." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="border-b border-border">
                <tr>
                  <th className={th}>Route</th>
                  <th className={th}>Upstream</th>
                  <th className={th}>Cost</th>
                  <th className={th}>Timeout</th>
                  <th className={th}>Status</th>
                  {isOp && <th className={`${th} text-right`}>Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className={td}>
                      <p className="font-medium">{r.name}</p>
                      <p className="font-mono text-xs text-accent">{r.pathPrefix}/*</p>
                    </td>
                    <td className={`${td} max-w-xs`}>
                      <p className="truncate font-mono text-xs text-muted" title={r.upstreamUrl}>
                        {r.upstreamUrl}
                      </p>
                      {r.stripPrefix && <p className="text-xs text-muted">prefix stripped</p>}
                    </td>
                    <td className={td}>{r.cost > 1 ? <Badge tone="warn">{r.cost}× units</Badge> : <span className="text-sm text-muted">1</span>}</td>
                    <td className={`${td} tabular-nums text-muted`}>{r.timeoutMs / 1000}s</td>
                    <td className={td}>{r.isActive ? <Badge tone="ok">active</Badge> : <Badge>disabled</Badge>}</td>
                    {isOp && (
                      <td className={`${td} text-right`}>
                        <div className="flex justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              void mutate(
                                () => api(`/routes/${r.id}`, { method: 'PATCH', json: { isActive: !r.isActive } }),
                                r.isActive ? 'Route disabled' : 'Route enabled',
                              )
                            }
                          >
                            {r.isActive ? 'Disable' : 'Enable'}
                          </Button>
                          <Button size="sm" variant="ghost" aria-label={`Edit ${r.name}`} onClick={() => setEditing(r)}>
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete ${r.name}`}
                            onClick={() => {
                              if (window.confirm(`Delete route ${r.pathPrefix}?`)) void mutate(() => api(`/routes/${r.id}`, { method: 'DELETE' }), 'Route deleted');
                            }}
                          >
                            <Trash2 className="size-3.5 text-err" />
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New route' : 'Edit route'}>
        <form key={current?.id ?? 'new'} onSubmit={(e) => void save(e)} className="space-y-4">
          <Field label="Name">
            <Input name="name" required maxLength={100} defaultValue={current?.name} placeholder="Orders service" autoFocus />
          </Field>
          <Field label="Path prefix">
            <Input name="pathPrefix" required defaultValue={current?.pathPrefix} placeholder="/v1/orders" className="font-mono" pattern="/[A-Za-z0-9\-._~/]*" />
          </Field>
          <Field label="Upstream URL">
            <Input name="upstreamUrl" type="url" required defaultValue={current?.upstreamUrl} placeholder="https://orders.internal:9000/orders" className="font-mono" />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="stripPrefix" defaultChecked={current?.stripPrefix ?? true} className="size-4 accent-[var(--accent)]" />
            Strip the prefix before forwarding (/v1/orders/42 → /42)
          </label>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Cost (units)" hint="Expensive endpoints can cost more.">
              <Input name="cost" type="number" min={1} max={1000} required defaultValue={current?.cost ?? 1} />
            </Field>
            <Field label="Timeout (ms)">
              <Input name="timeoutMs" type="number" min={100} max={60000} step={100} required defaultValue={current?.timeoutMs ?? 10000} />
            </Field>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              {editing === 'new' ? 'Create route' : 'Save changes'}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
