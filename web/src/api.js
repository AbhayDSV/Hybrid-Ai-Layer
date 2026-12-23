import { getAccessToken, refreshTokens, logout } from "./auth/cognito";

export class ApiError extends Error {
  constructor(status, code, body) {
    super(code || `HTTP_${status}`);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function send(path, { method = "GET", body, form } = {}, retried = false) {
  const token = await getAccessToken();

  if (!token) {
    logout();
    throw new ApiError(401, "AUTH_REQUIRED");
  }

  const headers = { Authorization: `Bearer ${token}` };
  let payload;

  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  const response = await fetch(path, {
    method,
    headers,
    body: payload,
    credentials: "same-origin"
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.status === 401) {
    if (!retried && (await refreshTokens())) {
      return send(path, { method, body, form }, true);
    }

    logout();
  }

  if (!response.ok) {
    throw new ApiError(response.status, data?.error, data);
  }

  return data;
}

function withQuery(path, params = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== "")
  ).toString();

  return query ? `${path}?${query}` : path;
}

export const api = {
  me: () => send("/api/app/me"),
  chat: query => send("/api/app/chat", { method: "POST", body: { query } }),
  decideAction: (actionId, decision) =>
    send(`/api/app/actions/${actionId}/${decision}`, { method: "POST", body: {} }),
  connectZoho: () => send("/api/mcp/zoho/connect", { method: "POST", body: {} }),
  disconnectZoho: () => send("/api/mcp/zoho/disconnect", { method: "POST", body: {} }),

  documents: () => send("/api/admin/documents"),
  uploadDocument: file => {
    const form = new FormData();
    form.append("file", file);
    return send("/api/admin/documents", { method: "POST", form });
  },
  deleteDocument: id => send(`/api/admin/documents/${id}`, { method: "DELETE" }),

  members: () => send("/api/admin/members"),
  addMember: body => send("/api/admin/members", { method: "POST", body }),
  updateMember: (sub, body) => send(`/api/admin/members/${sub}`, { method: "PATCH", body }),

  // scope: "admin" (own organization) or "platform" (all tenants)
  queryLogs: (scope, params) => send(withQuery(`/api/${scope}/logs/queries`, params)),
  logStats: (scope, params) => send(withQuery(`/api/${scope}/logs/stats`, params)),
  activityLogs: (scope, params) => send(withQuery(`/api/${scope}/logs/activity`, params)),

  tenants: () => send("/api/platform/tenants"),
  createTenant: body => send("/api/platform/tenants", { method: "POST", body }),
  updateTenant: (id, body) => send(`/api/platform/tenants/${id}`, { method: "PATCH", body }),
  tenantMembers: id => send(`/api/platform/tenants/${id}/members`),
  addTenantMember: (id, body) => send(`/api/platform/tenants/${id}/members`, { method: "POST", body }),
  updateTenantMember: (id, sub, body) =>
    send(`/api/platform/tenants/${id}/members/${sub}`, { method: "PATCH", body })
};
