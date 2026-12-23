export function Spinner({ className = "h-4 w-4" }) {
  return (
    <span
      className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${className}`}
      aria-hidden="true"
    />
  );
}

export function CenteredMessage({ title, children }) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="card max-w-md p-6 text-center">
        {title && <h1 className="mb-2 text-lg font-semibold">{title}</h1>}
        <div className="flex items-center justify-center gap-2 text-sm text-slate-600">{children}</div>
      </div>
    </div>
  );
}

const TONES = {
  slate: "bg-slate-100 text-slate-700",
  indigo: "bg-indigo-50 text-indigo-700",
  emerald: "bg-emerald-50 text-emerald-700",
  amber: "bg-amber-50 text-amber-800",
  red: "bg-red-50 text-red-700",
  sky: "bg-sky-50 text-sky-700",
  violet: "bg-violet-50 text-violet-700"
};

export function Badge({ tone = "slate", children, title }) {
  return (
    <span title={title} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

export function PageHeader({ title, description, actions }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
        {description && <p className="mt-1 text-sm text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function ErrorBanner({ error, onClose }) {
  if (!error) return null;

  return (
    <div className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      <span>{error}</span>
      {onClose && (
        <button className="text-red-500 hover:text-red-700" onClick={onClose} aria-label="Dismiss">✕</button>
      )}
    </div>
  );
}

export function StatCard({ label, value, hint }) {
  return (
    <div className="card p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export function EmptyRow({ colSpan, children }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-10 text-center text-sm text-slate-500">{children}</td>
    </tr>
  );
}

export function formatDate(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

export function formatBytes(bytes) {
  if (!bytes) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Human labels shared by chat and logs.
export const ROUTE_LABELS = {
  rag: { label: "Documents", tone: "violet" },
  zoho: { label: "Zoho MCP", tone: "sky" },
  mail: { label: "Zoho Mail", tone: "sky" },
  general: { label: "General", tone: "slate" },
  none: { label: "No route", tone: "slate" }
};

export function providerLabel(provider) {
  if (provider === "ollama") return { label: "Local LLM", tone: "emerald" };
  if (provider === "amazon-bedrock") return { label: "Bedrock", tone: "amber" };
  return { label: "No model", tone: "slate" };
}

export const ERROR_MESSAGES = {
  FORBIDDEN: "You do not have permission to do that.",
  RATE_LIMITED: "Too many requests. Please wait a moment.",
  ROLE_NOT_ASSIGNABLE: "You cannot assign or change that role.",
  CANNOT_MODIFY_SELF: "You cannot change your own role or status.",
  MEMBER_EMAIL_INVALID: "Enter a valid email address.",
  MEMBER_BELONGS_TO_OTHER_TENANT: "This user already belongs to another organization.",
  DOCUMENT_BUSY: "This document is being processed. Try again shortly.",
  TENANT_ALREADY_EXISTS: "An organization with this ID already exists.",
  TENANT_INVALID: "Organization ID must be 2-63 letters, numbers, - or _."
};

export function errorText(error) {
  return ERROR_MESSAGES[error?.code] || error?.code || "Request failed";
}
