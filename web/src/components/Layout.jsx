import { useState } from "react";
import { NavLink } from "react-router-dom";
import { useSession } from "../auth/SessionContext";
import { logout } from "../auth/cognito";
import { api } from "../api";

const NAV = [
  { to: "/chat", label: "Assistant", permission: "chat:use" },
  { to: "/documents", label: "Documents", permission: "documents:upload" },
  { to: "/members", label: "Members", permission: "members:manage" },
  { to: "/logs", label: "Query logs", permission: "logs:read" },
  { to: "/platform", label: "Platform", permission: "platform:manage" }
];

const ROLE_NAMES = {
  user: "Member",
  org_admin: "Organization admin",
  super_admin: "Super admin"
};

export default function Layout({ children }) {
  const { session, can } = useSession();
  const [open, setOpen] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  // Needed after new Zoho apps are added to the MCP server, so the
  // user can approve access to them.
  async function reconnectZoho() {
    setReconnecting(true);
    try {
      await api.disconnectZoho();
      const result = await api.connectZoho();
      window.location.assign(result.authorizationUrl);
    } catch {
      setReconnecting(false);
      window.alert("Zoho could not be reconnected. Please try again.");
    }
  }

  const links = NAV.filter(item => can(item.permission));

  const navigation = (
    <nav className="flex flex-col gap-1">
      {links.map(item => (
        <NavLink
          key={item.to}
          to={item.to}
          onClick={() => setOpen(false)}
          className={({ isActive }) =>
            `rounded-lg px-3 py-2 text-sm font-medium transition ${
              isActive ? "bg-indigo-50 text-indigo-700" : "text-slate-600 hover:bg-slate-100"
            }`
          }
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  );

  const account = (
    <div className="border-t border-slate-200 pt-4">
      <div className="truncate text-sm font-medium text-slate-800">
        {session.user.email || "Signed in"}
      </div>
      <div className="text-xs text-slate-500">
        {ROLE_NAMES[session.user.role] || session.user.role} · {session.tenant.name}
      </div>
      {session.connections.zoho === "authorized" && (
        <button className="btn-secondary mt-3 w-full" onClick={reconnectZoho} disabled={reconnecting}>
          {reconnecting ? "Reconnecting…" : "Reconnect Zoho"}
        </button>
      )}
      <button className="btn-secondary mt-2 w-full" onClick={logout}>Sign out</button>
    </div>
  );

  return (
    <div className="min-h-screen lg:flex">
      {/* Desktop sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col justify-between border-r border-slate-200 bg-white p-4 lg:flex lg:h-screen lg:sticky lg:top-0">
        <div>
          <div className="mb-6 px-3">
            <div className="text-base font-semibold text-slate-900">Hybrid AI</div>
            <div className="text-xs text-slate-500">{session.tenant.name}</div>
          </div>
          {navigation}
        </div>
        {account}
      </aside>

      {/* Mobile header */}
      <header className="sticky top-0 z-20 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3 lg:hidden">
        <div className="font-semibold">Hybrid AI</div>
        <button className="btn-secondary" onClick={() => setOpen(value => !value)} aria-expanded={open}>
          Menu
        </button>
      </header>

      {open && (
        <div className="border-b border-slate-200 bg-white p-4 lg:hidden">
          {navigation}
          <div className="mt-4">{account}</div>
        </div>
      )}

      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
