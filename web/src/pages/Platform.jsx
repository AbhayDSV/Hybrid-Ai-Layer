import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import MemberTable from "../components/MemberTable";
import { Badge, EmptyRow, ErrorBanner, PageHeader, Spinner, errorText, formatDate } from "../components/ui";
import Logs from "./Logs";

function TenantMembers({ tenant, onError }) {
  const [members, setMembers] = useState(null);

  const load = useCallback(async () => {
    try {
      const result = await api.tenantMembers(tenant.tenantId);
      setMembers(result.members);
    } catch (err) {
      onError(errorText(err));
    }
  }, [tenant.tenantId, onError]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="mt-4">
      <h2 className="mb-3 text-sm font-semibold text-slate-700">Members of {tenant.name}</h2>
      <MemberTable
        members={members}
        defaultRole="org_admin"
        onAdd={async body => {
          try {
            await api.addTenantMember(tenant.tenantId, body);
            await load();
            return true;
          } catch (err) {
            onError(errorText(err));
            return false;
          }
        }}
        onUpdate={async (sub, changes) => {
          try {
            await api.updateTenantMember(tenant.tenantId, sub, changes);
            await load();
          } catch (err) {
            onError(errorText(err));
          }
        }}
      />
    </div>
  );
}

function Organizations() {
  const [tenants, setTenants] = useState(null);
  const [selected, setSelected] = useState(null);
  const [form, setForm] = useState({ tenantId: "", name: "", adminEmail: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const result = await api.tenants();
      setTenants(result.tenants);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function create(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);

    try {
      await api.createTenant({
        tenantId: form.tenantId.trim(),
        name: form.name.trim(),
        adminEmail: form.adminEmail.trim() || undefined
      });
      setForm({ tenantId: "", name: "", adminEmail: "" });
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(tenant) {
    const status = tenant.status === "active" ? "suspended" : "active";

    if (status === "suspended" && !window.confirm(`Suspend ${tenant.name}? Its members will lose access.`)) {
      return;
    }

    try {
      await api.updateTenant(tenant.tenantId, { status });
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <>
      <ErrorBanner error={error} onClose={() => setError(null)} />

      <form className="card mb-4 grid gap-2 p-4 md:grid-cols-4" onSubmit={create}>
        <input className="input" required placeholder="Organization ID (e.g. ACME)" value={form.tenantId}
          onChange={event => setForm({ ...form, tenantId: event.target.value })} />
        <input className="input" required placeholder="Organization name" value={form.name}
          onChange={event => setForm({ ...form, name: event.target.value })} />
        <input className="input" type="email" placeholder="First admin email (optional)" value={form.adminEmail}
          onChange={event => setForm({ ...form, adminEmail: event.target.value })} />
        <button className="btn-primary" disabled={busy}>{busy && <Spinner />} Create organization</button>
      </form>

      <div className="card overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="th">Organization</th>
              <th className="th">ID</th>
              <th className="th">Members</th>
              <th className="th">Status</th>
              <th className="th">Created</th>
              <th className="th"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {tenants === null && <EmptyRow colSpan={6}><Spinner /> Loading…</EmptyRow>}
            {tenants?.length === 0 && <EmptyRow colSpan={6}>No organizations yet.</EmptyRow>}
            {tenants?.map(tenant => (
              <tr key={tenant.tenantId} className={selected?.tenantId === tenant.tenantId ? "bg-indigo-50/40" : ""}>
                <td className="td font-medium text-slate-900">{tenant.name}</td>
                <td className="td font-mono text-xs">{tenant.tenantId}</td>
                <td className="td tabular-nums">{tenant.memberCount}</td>
                <td className="td"><Badge tone={tenant.status === "active" ? "emerald" : "red"}>{tenant.status}</Badge></td>
                <td className="td whitespace-nowrap">{formatDate(tenant.createdAt)}</td>
                <td className="td whitespace-nowrap text-right">
                  <button className="btn-secondary mr-2"
                    onClick={() => setSelected(selected?.tenantId === tenant.tenantId ? null : tenant)}>
                    {selected?.tenantId === tenant.tenantId ? "Hide members" : "Members"}
                  </button>
                  <button className={tenant.status === "active" ? "btn-danger" : "btn-secondary"} onClick={() => toggle(tenant)}>
                    {tenant.status === "active" ? "Suspend" : "Activate"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected && <TenantMembers key={selected.tenantId} tenant={selected} onError={setError} />}
    </>
  );
}

export default function Platform() {
  const [tab, setTab] = useState("organizations");

  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      <PageHeader
        title="Platform"
        description="Manage organizations and review usage across every tenant."
      />

      <div className="mb-4 flex gap-1 rounded-lg bg-slate-100 p-1 text-sm sm:w-fit">
        {[["organizations", "Organizations"], ["logs", "All logs"]].map(([value, label]) => (
          <button
            key={value}
            className={`flex-1 rounded-md px-3 py-1.5 font-medium sm:flex-none ${tab === value ? "bg-white shadow-sm" : "text-slate-600"}`}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "organizations" ? <Organizations /> : <Logs scope="platform" embedded />}
    </div>
  );
}
