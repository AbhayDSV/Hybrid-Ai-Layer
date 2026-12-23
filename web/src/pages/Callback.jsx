import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { completeLogin } from "../auth/cognito";
import { CenteredMessage, Spinner } from "../components/ui";

export default function Callback() {
  const location = useLocation();
  const [error, setError] = useState(null);
  const handled = useRef(false);

  useEffect(() => {
    // StrictMode runs effects twice; the code can be used only once.
    if (handled.current) return;
    handled.current = true;

    completeLogin(location.search)
      .then(returnTo => {
        // Full reload so the app starts with the new session.
        window.location.replace(returnTo);
      })
      .catch(err => setError(err.message));
  }, [location.search]);

  if (error) {
    return (
      <CenteredMessage title="Sign-in failed">
        <span>
          {error === "LOGIN_DENIED" ? "Sign-in was cancelled." : "Your sign-in link expired."}{" "}
          <a className="text-indigo-600 underline" href="/login">Try again</a>
        </span>
      </CenteredMessage>
    );
  }

  return <CenteredMessage><Spinner /> Signing you in…</CenteredMessage>;
}
