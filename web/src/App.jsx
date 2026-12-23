import { Navigate, Route, Routes } from "react-router-dom";
import { hasSession } from "./auth/cognito";
import { SessionProvider, useSession } from "./auth/SessionContext";
import Layout from "./components/Layout";
import ZohoAutoConnect from "./components/ZohoAutoConnect";
import { CenteredMessage, Spinner } from "./components/ui";
import Login from "./pages/Login";
import Callback from "./pages/Callback";
import Chat from "./pages/Chat";
import Documents from "./pages/Documents";
import Members from "./pages/Members";
import Logs from "./pages/Logs";
import Platform from "./pages/Platform";

function RequirePermission({ permission, children }) {
  const { can } = useSession();
  return can(permission) ? children : <Navigate to="/chat" replace />;
}

function AuthenticatedApp() {
  const { status, error } = useSession();

  if (status === "loading") {
    return <CenteredMessage><Spinner /> Loading your workspace…</CenteredMessage>;
  }

  if (status === "denied") {
    return (
      <CenteredMessage title="No access">
        Your account is not a member of an active organization. Ask your
        administrator to add you.
      </CenteredMessage>
    );
  }

  if (status === "error") {
    return (
      <CenteredMessage title="Something went wrong">
        The gateway could not load your session ({error}). Check that the
        gateway is running and try again.
      </CenteredMessage>
    );
  }

  return (
    <ZohoAutoConnect>
      <Layout>
        <Routes>
          <Route path="/chat" element={<Chat />} />
          <Route path="/documents" element={<RequirePermission permission="documents:upload"><Documents /></RequirePermission>} />
          <Route path="/members" element={<RequirePermission permission="members:manage"><Members /></RequirePermission>} />
          <Route path="/logs" element={<RequirePermission permission="logs:read"><Logs scope="admin" /></RequirePermission>} />
          <Route path="/platform" element={<RequirePermission permission="platform:manage"><Platform /></RequirePermission>} />
          <Route path="*" element={<Navigate to="/chat" replace />} />
        </Routes>
      </Layout>
    </ZohoAutoConnect>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/auth/callback" element={<Callback />} />
      <Route
        path="/*"
        element={
          hasSession()
            ? <SessionProvider><AuthenticatedApp /></SessionProvider>
            : <Navigate to="/login" replace />
        }
      />
    </Routes>
  );
}
