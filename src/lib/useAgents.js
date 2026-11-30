import { useCallback, useEffect, useRef, useState } from "react";
import { fetchOverview, subscribeToAgents } from "./agents";
import { agentStatus } from "./agentStatus";

const REFRESH_MS = 60000;

/** Live agent overview. `version` changes on every refresh so detail views can reload. */
export function useAgents() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [version, setVersion] = useState(0);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await fetchOverview();
      // An older, slower response must not overwrite a newer one.
      if (request !== latest.current) return;
      setData(next);
      setError(null);
    } catch (e) {
      if (request === latest.current) setError(e);
    }
    if (request === latest.current) setVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    refresh();
    const unsubscribe = subscribeToAgents(refresh);
    // iPhone and iPad drop the live connection in the background.
    const onVisible = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [refresh]);

  const approvals = data?.approvals ?? [];
  const agents = (data?.agents ?? []).map((a) => {
    const pending = approvals.filter((p) => p.agent_id === a.id).length;
    return { ...a, pending, status: agentStatus(a, a.runs, pending) };
  });

  return { loaded: Boolean(data), agents, approvals, monthRuns: data?.monthRuns ?? [], error, version, refresh };
}
