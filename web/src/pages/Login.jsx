import { useState } from "react";
import { Navigate } from "react-router-dom";
import { hasSession, isConfigured, startLogin } from "../auth/cognito";
import { Spinner } from "../components/ui";

export default function Login() {
  const [busy, setBusy] = useState(false);

  if (hasSession()) {
    return <Navigate to="/chat" replace />;
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-b from-indigo-50 to-slate-50 px-4">
      <div className="card w-full max-w-sm p-8 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-600 text-lg font-bold text-white">
          AI
        </div>
        <h1 className="text-xl font-semibold">Hybrid AI Assistant</h1>
        <p className="mt-2 text-sm text-slate-500">
          Ask about company documents, your mailbox or anything else.
        </p>

        {isConfigured() ? (
          <button
            className="btn-primary mt-6 w-full"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              startLogin();
            }}
          >
            {busy && <Spinner />} Sign in
          </button>
        ) : (
          <p className="mt-6 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            Cognito is not configured. Create <code>web/.env.local</code> from
            <code> web/.env.example</code>.
          </p>
        )}
      </div>
    </div>
  );
}
