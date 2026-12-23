import { useState } from "react";
import { NavLink } from "react-router-dom";

const NAV = [
  { to: "/chat", label: "Chat" },
  { to: "/documents", label: "Documents" }
];

export default function Layout({ children }) {
  const [open, setOpen] = useState(false);

  const navigation = (
    <nav className="flex flex-col gap-1">
      {NAV.map(item => (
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

  return (
    <div className="min-h-screen lg:flex">
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-slate-200 bg-white p-4 lg:sticky lg:top-0 lg:flex lg:h-screen">
        <div className="mb-6 px-3">
          <div className="text-base font-semibold text-slate-900">RAG Chatbot</div>
          <div className="text-xs text-slate-500">Answers from your documents</div>
        </div>
        {navigation}
      </aside>

      {/* Mobile header */}
      <header className="sticky top-0 z-20 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3 lg:hidden">
        <div className="font-semibold">RAG Chatbot</div>
        <button className="btn-secondary" onClick={() => setOpen(value => !value)} aria-expanded={open}>
          Menu
        </button>
      </header>

      {open && <div className="border-b border-slate-200 bg-white p-4 lg:hidden">{navigation}</div>}

      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
