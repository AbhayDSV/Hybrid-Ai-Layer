import { Fragment, useCallback, useEffect, useState } from "react";
import { api } from "../api";
import {
  Badge, EmptyRow, ErrorBanner, PageHeader, ROUTE_LABELS, Spinner, StatCard,
  errorText, formatDate, providerLabel
} from "../components/ui";

const PAGE_SIZE = 25;

function percent(part, total) {
  return total ? `${Math.round((part / total) * 100)}%` : "0%";
}

function QueryTable({ items, showTenant }) {
  const [open, setOpen] = useState(null);
  const columns = showTenant ? 9 : 8;

  return (
    <div className="card overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-200">
        <thead className="bg-slate-50">
          <tr>
            <th className="th">Time</th>
            {showTenant && <th className="th">Organization</th>}
            <th className="th">User</th>
            <th className="th">Route</th>
            <th className="th">Answered by</th>
            <th className="th">Tools</th>
            <th className="th">Evidence</th>
            <th className="th">Latency</th>
            <th className="th">Result</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {items === null && <EmptyRow colSpan={columns}><Spinner /> Loading…</EmptyRow>}
          {items?.length === 0 && <EmptyRow colSpan={columns}>No questions match these filters.</EmptyRow>}
          {items?.map(item => {
            const route = ROUTE_LABELS[item.route] || ROUTE_LABELS.none;
            const provider = providerLabel(item.finalProvider);
            const expanded = open === item.requestId;

            return (
              <Fragment key={item.requestId}>
                <tr
                  className="cursor-pointer hover:bg-slate-50"
                  onClick={() => setOpen(expanded ? null : item.requestId)}
                >
                  <td className="td whitespace-nowrap">{formatDate(item.createdAt)}</td>
                  {showTenant && <td className="td">{item.tenantId}</td>}
                  <td className="td max-w-[12rem] truncate" title={item.actorEmail || item.actorId}>
                    {item.actorEmail || <span className="font-mono text-xs">{item.actorId.slice(0, 8)}…</span>}
                  </td>
                  <td className="td"><Badge tone={route.tone}>{route.label}</Badge></td>
                  <td className="td whitespace-nowrap">
                    <Badge tone={provider.tone}>{provider.label}</Badge>
                    {item.escalated && <span className="ml-1"><Badge tone="amber">Escalated</Badge></span>}
                  </td>
                  <td className="td">{item.tools?.length ? item.tools.map(tool => `${tool.name.replace(/^Zoho[A-Za-z]*_/, "")}${tool.readOnly === false ? " ✎" : ""}`).join(", ") : "—"}</td>
                  <td className="td tabular-nums">{item.evidenceCount || "—"}</td>
                  <td className="td tabular-nums whitespace-nowrap">{(item.latencyMs / 1000).toFixed(1)}s</td>
                  <td className="td">
                    <Badge tone={item.success ? "emerald" : "red"}>{item.success ? "Answered" : "Not answered"}</Badge>
                  </td>
                </tr>
                {expanded && (
                  <tr className="bg-slate-50">
                    <td colSpan={columns} className="px-4 py-3 text-xs text-slate-600">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div><span className="font-semibold">Request ID:</span> <span className="font-mono">{item.requestId}</span></div>
                        <div><span className="font-semibold">Model:</span> {item.model || "—"}</div>
                        <div><span className="font-semibold">Routing:</span> {item.routeSource || "—"}{item.routeReason ? ` — ${item.routeReason}` : ""}</div>
                        <div><span className="font-semibold">Routes tried:</span> {item.routesTried?.join(" → ") || "—"}</div>
                        {item.fallbackReason && <div><span className="font-semibold">Fallback reason:</span> {item.fallbackReason}</div>}
                        {item.errorCode && <div><span className="font-semibold">Error:</span> {item.errorCode}</div>}
                        {item.questionPreview && <div className="sm:col-span-2"><span className="font-semibold">Question:</span> {item.questionPreview}</div>}
                        <div className="sm:col-span-2">
                          <span className="font-semibold">Attempts:</span>{" "}
                          {item.attempts?.length
                            ? item.attempts.map(a => `${a.route}/${a.provider} ${a.status} (${a.duration_ms ?? "?"}ms)`).join(" · ")
                            : "—"}
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ActivityTable({ items, showTenant }) {
  const columns = showTenant ? 6 : 5;

  return (
    <div className="card overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-200">
        <thead className="bg-slate-50">
          <tr>
            <th className="th">Time</th>
            {showTenant && <th className="th">Organization</th>}
            <th className="th">Admin</th>
            <th className="th">Action</th>
            <th className="th">Target</th>
            <th className="th">Result</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {items === null && <EmptyRow colSpan={columns}><Spinner /> Loading…</EmptyRow>}
          {items?.length === 0 && <EmptyRow colSpan={columns}>No admin activity yet.</EmptyRow>}
          {items?.map((item, index) => (
            <tr key={`${item.requestId}-${index}`}>
              <td className="td whitespace-nowrap">{formatDate(item.createdAt)}</td>
              {showTenant && <td className="td">{item.tenantId}</td>}
              <td className="td">{item.actorEmail || item.actorId}</td>
              <td className="td font-medium">{item.action.replaceAll("_", " ").toLowerCase()}</td>
              <td className="td max-w-xs truncate">
                {item.target?.email || item.target?.documentId || item.target?.tenantId || "—"}
              </td>
              <td className="td">
                <Badge tone={item.outcome === "success" ? "emerald" : "red"}>{item.outcome}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// scope "admin": the signed-in admin's organization.
// scope "platform": all organizations (super admin), with a tenant filter.
export default function Logs({ scope = "admin", embedded = false }) {
  const [tab, setTab] = useState("queries");
  const [filters, setFilters] = useState({ route: "", provider: "", success: "", tenantId: "" });
  const [skip, setSkip] = useState(0);
  const [data, setData] = useState({ items: null, total: 0 });
  const [stats, setStats] = useState(null);
  const [error, setError] = useState(null);

  const showTenant = scope === "platform";

  const load = useCallback(async () => {
    setError(null);
    setData(current => ({ ...current, items: null }));

    const params = { ...filters, limit: PAGE_SIZE, skip };

    try {
      if (tab === "queries") {
        const [list, summary] = await Promise.all([
          api.queryLogs(scope, params),
          api.logStats(scope, filters)
        ]);
        setData({ items: list.items, total: list.total });
        setStats(summary.stats);
      } else {
        const list = await api.activityLogs(scope, { tenantId: filters.tenantId, limit: PAGE_SIZE, skip });
        setData({ items: list.items, total: list.total });
      }
    } catch (err) {
      setError(errorText(err));
      setData({ items: [], total: 0 });
    }
  }, [scope, tab, filters, skip]);

  useEffect(() => {
    load();
  }, [load]);

  function setFilter(key, value) {
    setSkip(0);
    setFilters(current => ({ ...current, [key]: value }));
  }

  const local = stats?.byProvider?.ollama || 0;
  const cloud = stats?.byProvider?.["amazon-bedrock"] || 0;

  return (
    <div className={embedded ? "" : "mx-auto max-w-7xl px-4 py-6"}>
      {!embedded && (
        <PageHeader
          title="Query logs"
          description="Every question asked in your organization: how it was routed, which model answered and which tools ran."
          actions={<button className="btn-secondary" onClick={load}>Refresh</button>}
        />
      )}

      <ErrorBanner error={error} onClose={() => setError(null)} />

      <div className="mb-4 flex gap-1 rounded-lg bg-slate-100 p-1 text-sm sm:w-fit">
        {[["queries", "Questions"], ["activity", "Admin activity"]].map(([value, label]) => (
          <button
            key={value}
            className={`flex-1 rounded-md px-3 py-1.5 font-medium sm:flex-none ${tab === value ? "bg-white shadow-sm" : "text-slate-600"}`}
            onClick={() => { setTab(value); setSkip(0); }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "queries" && stats && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <StatCard label="Questions" value={stats.total} />
          <StatCard label="Local LLM" value={local} hint={percent(local, stats.total)} />
          <StatCard label="Bedrock" value={cloud} hint={percent(cloud, stats.total)} />
          <StatCard label="Escalated" value={stats.escalated} hint={percent(stats.escalated, stats.total)} />
          <StatCard label="Not answered" value={stats.failed} hint={percent(stats.failed, stats.total)} />
          <StatCard label="Avg latency" value={`${(stats.avgLatencyMs / 1000).toFixed(1)}s`} />
        </div>
      )}

      <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {showTenant && (
          <input
            className="input"
            placeholder="Organization ID (all)"
            value={filters.tenantId}
            onChange={event => setFilter("tenantId", event.target.value.trim())}
          />
        )}
        {tab === "queries" && (
          <>
            <select className="input" value={filters.route} onChange={event => setFilter("route", event.target.value)}>
              <option value="">All routes</option>
              <option value="rag">Documents (RAG)</option>
              <option value="zoho">Zoho MCP tools</option>
              <option value="general">General</option>
              <option value="none">No route</option>
            </select>
            <select className="input" value={filters.provider} onChange={event => setFilter("provider", event.target.value)}>
              <option value="">All models</option>
              <option value="ollama">Local LLM</option>
              <option value="amazon-bedrock">Bedrock</option>
              <option value="none">No model</option>
            </select>
            <select className="input" value={filters.success} onChange={event => setFilter("success", event.target.value)}>
              <option value="">All results</option>
              <option value="true">Answered</option>
              <option value="false">Not answered</option>
            </select>
          </>
        )}
      </div>

      {tab === "queries"
        ? <QueryTable items={data.items} showTenant={showTenant} />
        : <ActivityTable items={data.items} showTenant={showTenant} />}

      <div className="mt-3 flex items-center justify-between text-sm text-slate-500">
        <span>{data.total} total</span>
        <div className="flex gap-2">
          <button className="btn-secondary" disabled={skip === 0} onClick={() => setSkip(Math.max(skip - PAGE_SIZE, 0))}>Previous</button>
          <button className="btn-secondary" disabled={skip + PAGE_SIZE >= data.total} onClick={() => setSkip(skip + PAGE_SIZE)}>Next</button>
        </div>
      </div>
    </div>
  );
}
