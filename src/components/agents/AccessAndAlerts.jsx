import { useCallback, useEffect, useState } from "react";
import { Button, Card, CardHeader } from "../ui";
import { acknowledgeAlert, fetchAccessAndAlerts, revokeClient, sendTestAlert } from "../../lib/agents";
import { formatWhen } from "../../lib/agentStatus";

function deliveryText(alert) {
  const sent = Object.keys(alert.channels_sent ?? {}).map((k) => `${k}: ${alert.channels_sent[k].startsWith("skipped") || k === "skipped" ? alert.channels_sent[k] : "sent"}`);
  if (alert.last_error) return `Not delivered. ${alert.last_error}`;
  if (alert.delivered_at) return sent.length ? sent.join(", ") : "No push for this tier";
  return "Waiting to send";
}

export default function AccessAndAlerts({ version, onDone, onError }) {
  const [data, setData] = useState({ clients: [], alerts: [] });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchAccessAndAlerts());
    } catch (e) {
      onError(`Couldn't load access and alerts: ${e.message}`);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load, version]);

  async function act(work, doneText) {
    setBusy(true);
    try {
      await work();
      onDone(doneText);
      await load();
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function revoke(client) {
    if (!window.confirm(`Cut off "${client.label}"? Its next call will be refused.`)) return;
    act(() => revokeClient(client.client_id), "Access revoked");
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card noPadding>
        <CardHeader title="Agent access" subtitle="Connections allowed to use the agent tools." />
        <div className="px-5 py-2">
          {!data.clients.length && <p className="text-[12px] text-ink-muted">No connection is allowed yet.</p>}
          <ul className="divide-y divide-line">
            {data.clients.map((c) => (
              <li key={c.client_id} className="py-2 flex items-center gap-3">
                <div className="min-w-0">
                  <p className="text-[13px] text-white">{c.label}</p>
                  <p className="text-[11px] text-ink-muted truncate">{c.client_id}</p>
                </div>
                <Button variant="danger" className="ml-auto min-h-[44px]" disabled={busy} onClick={() => revoke(c)}>Revoke</Button>
              </li>
            ))}
          </ul>
        </div>
      </Card>
      <Card noPadding>
        <CardHeader
          title="Alerts"
          action={
            <Button variant="secondary" className="min-h-[44px]" disabled={busy} onClick={() => act(sendTestAlert, "Test alert created")}>
              Send test alert
            </Button>
          }
        />
        <div className="px-5 py-2">
          {!data.alerts.length && <p className="text-[12px] text-ink-muted">No open alerts.</p>}
          <ul className="divide-y divide-line">
            {data.alerts.map((a) => (
              <li key={a.id} className="py-2 flex items-center gap-3">
                <div className="min-w-0">
                  <p className="text-[13px] text-white break-words">{a.title}</p>
                  <p className="text-[11px] text-ink-muted break-words">{formatWhen(a.created_at)} · {deliveryText(a)}</p>
                </div>
                <Button
                  variant="secondary"
                  className="ml-auto min-h-[44px]"
                  disabled={busy}
                  onClick={() => act(() => acknowledgeAlert(a.id), "Alert cleared")}
                >
                  Clear
                </Button>
              </li>
            ))}
          </ul>
        </div>
      </Card>
    </div>
  );
}
