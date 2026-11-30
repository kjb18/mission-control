import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button, Card } from "../components/ui";
import { supabase } from "../lib/supabaseClient";
import { consentWarnings, redirectHost } from "../lib/oauthConsent";

// Supabase's OAuth server sends the owner here to approve an agent connector.
// The path must match Authentication > OAuth Server > Authorization Path.
export default function OAuthConsent() {
  const [params] = useSearchParams();
  const authorizationId = params.get("authorization_id");
  const [details, setDetails] = useState(null);
  const [isAllowed, setIsAllowed] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!authorizationId) throw new Error("This page only works when Claude sends you here to connect.");
      const { data, error: detailsError } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
      if (detailsError) throw detailsError;
      // Already approved earlier: Supabase returns only the redirect.
      if (!data.authorization_id) {
        window.location.assign(data.redirect_url);
        return;
      }
      const { data: row, error: listError } = await supabase
        .from("agent_oauth_clients")
        .select("client_id")
        .eq("client_id", data.client.id)
        .maybeSingle();
      if (listError) throw listError;
      if (cancelled) return;
      setIsAllowed(Boolean(row));
      setDetails(data);
    }
    load().catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [authorizationId]);

  async function decide(approve) {
    setBusy(true);
    const oauth = supabase.auth.oauth;
    // Both calls redirect the browser back to the client on success.
    const { error: decideError } = approve
      ? await oauth.approveAuthorization(authorizationId)
      : await oauth.denyAuthorization(authorizationId);
    if (decideError) {
      setError(decideError.message);
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-base-950 flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <h1 className="text-lg font-medium text-white">Connect an agent</h1>
        {error && (
          <p role="alert" className="mt-3 text-[13px] text-red-700">
            {error}
          </p>
        )}
        {!error && !details && <p className="mt-3 text-[13px] text-ink-secondary">Checking the request…</p>}
        {!error && details && (
          <>
            <p className="mt-3 text-[13px] text-ink-secondary">
              <strong className="text-white">{details.client.name}</strong> wants to connect to Mission Control. You will
              be sent back to <strong className="text-white">{redirectHost(details.redirect_uri)}</strong>.
            </p>
            <p className="mt-2 text-[13px] text-ink-secondary">
              Mission Control lets an allowed connection read agent settings, instructions and messages, answer
              messages and log runs. One connection covers all your agents.
            </p>
            {consentWarnings(details, isAllowed).map((w) => (
              <p key={w} className="mt-3 rounded-lg border border-amber-300 bg-amber-100 p-3 text-[13px] text-amber-800">
                {w}
              </p>
            ))}
            <div className="mt-5 flex gap-3">
              <Button onClick={() => decide(true)} disabled={busy} className="flex-1 min-h-[44px]">
                Approve
              </Button>
              <Button variant="secondary" onClick={() => decide(false)} disabled={busy} className="flex-1 min-h-[44px]">
                Deny
              </Button>
            </div>
          </>
        )}
      </Card>
    </main>
  );
}
