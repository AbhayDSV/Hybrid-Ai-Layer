import { useState } from "react";
import { useSession } from "../auth/SessionContext";
import { Badge, EmptyRow, Spinner, formatDate } from "./ui";

export const ROLE_OPTIONS = [
  { value: "user", label: "Member" },
  { value: "org_admin", label: "Organization admin" },
  { value: "super_admin", label: "Super admin" }
];

// Member list with an add form. Used by org admins (own
// organization) and super admins (any organization).
export default function MemberTable({ members, onAdd, onUpdate, defaultRole = "user" }) {
  const { session } = useSession();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(defaultRole);
  const [busy, setBusy] = useState(null);

  const isSuperAdmin = session.user.role === "super_admin";
  const roles = ROLE_OPTIONS.filter(option => isSuperAdmin || option.value !== "super_admin");

  async function run(key, action) {
    setBusy(key);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <form
        className="card mb-4 flex flex-col gap-2 p-4 sm:flex-row"
        onSubmit={event => {
          event.preventDefault();
          run("add", async () => {
            const ok = await onAdd({ email: email.trim(), role });
            if (ok) setEmail("");
          });
        }}
      >
        <input
          className="input"
          type="email"
          required
          placeholder="name@company.com"
          value={email}
          onChange={event => setEmail(event.target.value)}
        />
        <select className="input sm:w-56" value={role} onChange={event => setRole(event.target.value)}>
          {roles.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <button className="btn-primary shrink-0" disabled={busy === "add"}>
          {busy === "add" && <Spinner />} Add member
        </button>
      </form>

      <div className="card overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="th">Email</th>
              <th className="th">Role</th>
              <th className="th">Status</th>
              <th className="th">Added</th>
              <th className="th"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {members === null && <EmptyRow colSpan={5}><Spinner /> Loading…</EmptyRow>}
            {members?.length === 0 && <EmptyRow colSpan={5}>No members yet.</EmptyRow>}
            {members?.map(member => {
              const self = member.cognitoSub === session.user.actorId;
              const locked = self || (member.role === "super_admin" && !isSuperAdmin);

              return (
                <tr key={member.cognitoSub}>
                  <td className="td font-medium text-slate-900">
                    {member.email || <span className="font-mono text-xs text-slate-500">{member.cognitoSub}</span>}
                    {self && <span className="ml-2 text-xs text-slate-400">(you)</span>}
                  </td>
                  <td className="td">
                    <select
                      className="input w-48 py-1.5"
                      value={member.role || "user"}
                      disabled={locked || busy === member.cognitoSub}
                      onChange={event => run(member.cognitoSub, () => onUpdate(member.cognitoSub, { role: event.target.value }))}
                    >
                      {(locked ? ROLE_OPTIONS : roles).map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </td>
                  <td className="td">
                    <Badge tone={member.status === "active" ? "emerald" : "slate"}>{member.status}</Badge>
                  </td>
                  <td className="td whitespace-nowrap">{formatDate(member.createdAt)}</td>
                  <td className="td text-right">
                    {!locked && (
                      <button
                        className={member.status === "active" ? "btn-danger" : "btn-secondary"}
                        disabled={busy === member.cognitoSub}
                        onClick={() => run(member.cognitoSub, () => onUpdate(member.cognitoSub, {
                          status: member.status === "active" ? "disabled" : "active"
                        }))}
                      >
                        {member.status === "active" ? "Disable" : "Enable"}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
