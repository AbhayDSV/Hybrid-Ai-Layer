import { useEffect, useState } from "react";
import { api } from "../api";
import { useSession } from "../auth/SessionContext";
import { CenteredMessage, Spinner } from "./ui";

const ATTEMPT_KEY = "hag.zohoAutoConnect";

function attemptedThisSession() {
  try {
    return sessionStorage.getItem(ATTEMPT_KEY) === "1";
  } catch {
    return true;
  }
}

function markAttempted() {
  try {
    sessionStorage.setItem(ATTEMPT_KEY, "1");
  } catch {
    // Without storage we simply do not auto-connect again.
  }
}

// Right after sign-in, sends users without a Zoho connection to
// Zoho's consent screen once per browser session. If they decline or
// it fails, the chat shows a manual "Connect Zoho" button instead of
// looping back to Zoho.
export default function ZohoAutoConnect({ children }) {
  const { session } = useSession();
  const returningFromZoho = new URLSearchParams(window.location.search).has("zoho");

  const shouldConnect =
    session.connections.zoho === "not_connected" &&
    !returningFromZoho &&
    !attemptedThisSession();

  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!shouldConnect) return;

    markAttempted();

    api.connectZoho()
      .then(result => window.location.assign(result.authorizationUrl))
      .catch(() => setFailed(true));
  }, [shouldConnect]);

  if (shouldConnect && !failed) {
    return <CenteredMessage><Spinner /> Connecting your Zoho account…</CenteredMessage>;
  }

  return children;
}
