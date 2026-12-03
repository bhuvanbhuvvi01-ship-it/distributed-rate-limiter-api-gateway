import { Building2, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { AlgorithmBadge, Button, Card, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Select, StatusBadge, TableSkeleton, td, th } from '../components/ui';
import { ApiError, api, type Plan, type TenantSummary } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/hooks';

const toSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

export function TenantsPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const tenants = useApi<{ data: TenantSummary[] }>('/tenants', { pollMs: 5000 });
  const plans = useApi<{ data: Plan[] }>('/plans');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [saving, setSaving] = useState(false);

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const planId = new FormData(e.currentTarget).get('planId') as string;
    setSaving(true);
    try {
      const res = await api<{ tenant: { id: string; name: string } }>('/tenants', { method: 'POST', json: { name, slug, planId } });
      toast.success(`Tenant “${res.tenant.name}” created. Issue it an API key next.`);
      navigate(`/tenants/${res.tenant.id}`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not create tenant');
    } finally {
      setSaving(false);
    }
  };

  const newButton = can('OPERATOR') ? (
    <Button variant="primary" onClick={() => setOpen(true)} disabled={!plans.data?.data.length} title={!plans.data?.data.length ? 'Create a plan first' : undefined}>
      <Plus className="size-4" /> New tenant
    </Button>
  ) : null;

  const rows = tenants.data?.data ?? [];

  return (
    <>
      <PageHeader title="Tenants & keys" description="Each tenant gets a plan; all of its API keys share that plan’s rate limit." action={newButton} />
      <Card>
        {tenants.loading && !tenants.data ? (
          <TableSkeleton />
        ) : tenants.error ? (
          <ErrorState message={tenants.error.message} onRetry={() => void tenants.reload()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<Building2 className="size-5" />} title="No tenants yet" description="Create a tenant for each customer or team that calls your APIs." action={newButton} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="border-b border-border">
                <tr>
                  <th className={th}>Tenant</th>
                  <th className={th}>Plan</th>
                  <th className={th}>Keys</th>
                  <th className={th}>Last minute</th>
                  <th className={th}>Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((t) => (
                  <tr key={t.id} className="cursor-pointer hover:bg-surface-2/60" onClick={() => navigate(`/tenants/${t.id}`)}>
                    <td className={td}>
                      <Link to={`/tenants/${t.id}`} className="font-medium hover:text-accent" onClick={(e) => e.stopPropagation()}>
                        {t.name}
                      </Link>
                      <p className="font-mono text-xs text-muted">{t.slug}</p>
                    </td>
                    <td className={td}>
                      <span className="mr-2 font-medium">{t.plan.name}</span>
                      <AlgorithmBadge algorithm={t.plan.algorithm} />
                      <p className="text-xs text-muted">
                        {t.plan.limit.toLocaleString()} req / {t.plan.windowSeconds}s
                      </p>
                    </td>
                    <td className={`${td} tabular-nums`}>{t.activeKeys}</td>
                    <td className={`${td} tabular-nums`}>
                      <span className="text-ok">{t.lastMinute.allowed}</span>
                      <span className="text-muted"> / </span>
                      <span className={t.lastMinute.throttled ? 'text-warn' : 'text-muted'}>{t.lastMinute.throttled} throttled</span>
                    </td>
                    <td className={td}>
                      <StatusBadge status={t.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Dialog open={open} onClose={() => setOpen(false)} title="New tenant">
        <form onSubmit={(e) => void create(e)} className="space-y-4">
          <Field label="Name">
            <Input
              required
              maxLength={100}
              autoFocus
              value={name}
              placeholder="Acme Corp"
              onChange={(e) => {
                setName(e.target.value);
                if (!slugTouched) setSlug(toSlug(e.target.value));
              }}
            />
          </Field>
          <Field label="Slug" hint="Sent upstream in the x-gateway-tenant header.">
            <Input
              required
              minLength={2}
              maxLength={48}
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              className="font-mono"
              value={slug}
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(e.target.value.toLowerCase());
              }}
            />
          </Field>
          <Field label="Plan">
            <Select name="planId" required className="w-full">
              {plans.data?.data.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.limit.toLocaleString()} req / {p.windowSeconds}s
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              Create tenant
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
