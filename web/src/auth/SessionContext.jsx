import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "../api";

const SessionContext = createContext(null);

// Loads the signed-in member's role, organization and Zoho status.
export function SessionProvider({ children }) {
  const [state, setState] = useState({ status: "loading", session: null, error: null });

  const reload = useCallback(async () => {
    try {
      const session = await api.me();
      setState({ status: "ready", session, error: null });
    } catch (error) {
      setState({
        status: error.status === 403 ? "denied" : "error",
        session: null,
        error: error.code || "SESSION_FAILED"
      });
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const can = permission =>
    Boolean(state.session?.user?.permissions?.includes(permission));

  return (
    <SessionContext.Provider value={{ ...state, reload, can }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  return useContext(SessionContext);
}
