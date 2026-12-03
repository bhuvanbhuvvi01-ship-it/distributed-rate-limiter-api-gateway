import { Gauge, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { AlgorithmBadge, Button, Card, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Select, Skeleton } from '../components/ui';
import { ALGORITHM_HELP } from '../lib/algorithms';
import { ApiError, api, type Algorithm, type Plan } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';


function describe(p: Plan): string {
  const perSecond = p.limit / p.windowSeconds;
  const rate = perSecond >= 1 ? `≈ ${Math.round(perSecond * 10) / 10} req/s sustained` : `≈ ${Math.round(perSecond * 60 * 10) / 10} req/min sustained`;
  return p.algorithm === 'TOKEN_BUCKET' ? `${rate}, bursts up to ${(p.burst ?? p.limit).toLocaleString()}` : rate;
}

export function PlansPage() {
  const { can } = useAuth();
  const { data, loading, error, reload } = useApi<{ data: Plan[] }>('/plans');
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const [algorithm, setAlgorithm] = useState<Algorithm>('TOKEN_BUCKET');
  const [saving, setSaving] = useState(false);

  const openEditor = (p: Plan | 'new') => {
    setAlgorithm(p === 'new' ? 'TOKEN_BUCKET' : p.algorithm);
    setEditing(p);
  };

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const burst = Number(f.get('burst'));
    const body = {
      name: f.get('name'),
      algorithm,
      limit: Number(f.get('limit')),
      windowSeconds: Number(f.get('windowSeconds')),
      burst: algorithm === 'TOKEN_BUCKET' && burst > 0 ? burst : null,
    };
    setSaving(true);
    try {
      if (editing === 'new') await api('/plans', { method: 'POST', json: body });
      else if (editing) await api(`/plans/${editing.id}`, { method: 'PATCH', json: body });
      toast.success(editing === 'new' ? 'Plan created' : 'Plan updated: live on every gateway instance');
      setEditing(null);
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not save plan');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (p: Plan) => {
    if (!window.confirm(`Delete plan “${p.name}”?`)) return;
    try {
      await api(`/plans/${p.id}`, { method: 'DELETE' });
      toast.success('Plan deleted');
      await reload();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Delete failed');
    }
  };

  const current = editing && editing !== 'new' ? editing : undefined;

  return (
    <>
      <PageHeader
        title="Rate-limit plans"
        description="Policies enforced atomically in Redis with Lua scripts, consistent across every gateway replica."
        action={
          can('OPERATOR') && (
            <Button variant="primary" onClick={() => openEditor('new')}>
              <Plus className="size-4" /> New plan
            </Button>
          )
        }
      />

      {loading && !data ? (
        <div className="grid gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-44" />
          ))}
        </div>
      ) : error ? (
        <Card>
          <ErrorState message={error.message} onRetry={() => void reload()} />
        </Card>
      ) : data && data.data.length === 0 ? (
        <Card>
          <EmptyState icon={<Gauge className="size-5" />} title="No plans yet" description="A plan defines the algorithm, limit and window that tenants are held to." />
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {data?.data.map((p) => (
            <Card key={p.id} className="flex flex-col p-5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="font-semibold">{p.name}</h2>
                  <div className="mt-1">
                    <AlgorithmBadge algorithm={p.algorithm} />
                  </div>
                </div>
                {can('OPERATOR') && (
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" aria-label={`Edit ${p.name}`} onClick={() => openEditor(p)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    {can('ADMIN') && (
                      <Button size="sm" variant="ghost" aria-label={`Delete ${p.name}`} onClick={() => void remove(p)}>
                        <Trash2 className="size-3.5 text-err" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <p className="mt-4 text-3xl font-semibold tabular-nums">
                {p.limit.toLocaleString()}
                <span className="ml-1 text-sm font-normal text-muted">req / {p.windowSeconds}s</span>
              </p>
              <p className="mt-1 text-xs text-muted">{describe(p)}</p>
              <p className="mt-auto pt-4 text-xs text-muted">
                {p.tenantCount ?? 0} tenant{p.tenantCount === 1 ? '' : 's'}
              </p>
            </Card>
          ))}
        </div>
      )}

      <div className="mt-8 grid gap-4 md:grid-cols-3">
        {(Object.keys(ALGORITHM_HELP) as Algorithm[]).map((a) => (
          <div key={a} className="rounded-xl border border-dashed border-border p-4">
            <p className="text-sm font-medium">{ALGORITHM_HELP[a].title}</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">{ALGORITHM_HELP[a].body}</p>
          </div>
        ))}
      </div>

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New plan' : `Edit ${current?.name ?? 'plan'}`}>
        <form key={current?.id ?? 'new'} onSubmit={(e) => void save(e)} className="space-y-4">
          <Field label="Name">
            <Input name="name" required maxLength={60} defaultValue={current?.name} placeholder="Pro" autoFocus />
          </Field>
          <Field label="Algorithm" hint={ALGORITHM_HELP[algorithm].body}>
            <Select className="w-full" value={algorithm} onChange={(e) => setAlgorithm(e.target.value as Algorithm)}>
              <option value="TOKEN_BUCKET">Token bucket</option>
              <option value="SLIDING_WINDOW">Sliding window (log)</option>
              <option value="FIXED_WINDOW">Fixed window</option>
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Requests">
              <Input name="limit" type="number" min={1} max={1_000_000} required defaultValue={current?.limit ?? 100} />
            </Field>
            <Field label="Per (seconds)">
              <Input name="windowSeconds" type="number" min={1} max={86_400} required defaultValue={current?.windowSeconds ?? 60} />
            </Field>
          </div>
          {algorithm === 'TOKEN_BUCKET' && (
            <Field label="Burst capacity" hint="Maximum tokens in the bucket. Leave empty to use the request limit.">
              <Input name="burst" type="number" min={1} defaultValue={current?.burst ?? ''} placeholder="Same as limit" />
            </Field>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              {editing === 'new' ? 'Create plan' : 'Save changes'}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
