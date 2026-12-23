// API client for the RAG chatbot backend.
// Requests go to /api, which Vite proxies to the backend in development.

const API_KEY = import.meta.env.VITE_API_KEY || "";

export class ApiError extends Error {
  constructor(status, message) {
    super(message || `Request failed (${status})`);
    this.status = status;
  }
}

async function request(path, { method = "GET", body, form } = {}) {
  const headers = { "X-API-Key": API_KEY };
  let payload;

  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let response;

  try {
    response = await fetch(path, { method, headers, body: payload });
  } catch {
    throw new ApiError(0, "Cannot reach the backend. Is it running?");
  }

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const message = response.status === 401
      ? "Unauthorized: check VITE_API_KEY in frontend/.env.local"
      : data?.error;
    throw new ApiError(response.status, message);
  }

  return data;
}

export const api = {
  chat: ({ query, mode, documentId }) =>
    request("/api/chat", {
      method: "POST",
      body: { query, mode, ...(documentId ? { document_id: documentId } : {}) }
    }),

  documents: () => request("/api/documents"),

  uploadDocument: file => {
    const form = new FormData();
    form.append("file", file);
    return request("/api/documents", { method: "POST", form });
  },

  deleteDocument: id => request(`/api/documents/${id}`, { method: "DELETE" })
};
