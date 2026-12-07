import { useCallback, useEffect, useState } from "react";
import { createLinkCode, listLinkedApps, unlinkApp } from "../../lib/barracks";

const when = (iso) =>
  iso ? new Date(iso).toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }) : "never";

/** Links Barracks apps to Mission Control and lists the ones already linked. */
export default function BarracksLink() {
  const [code, setCode] = useState(null);
  const [apps, setApps] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => listLinkedApps().then(setApps).catch(setError), []);
  useEffect(() => { refresh(); }, [refresh]);

  const makeCode = async () => {
    setBusy(true);
    setError(null);
    try {
      setCode((await createLinkCode()).code);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (id) => {
    try {
      await unlinkApp(id);
      await refresh();
    } catch (e) {
      setError(e);
    }
  };

  const active = apps.filter((a) => !a.revoked_at);

  return (
    <section className="rounded-xl border border-line bg-base-900 px-4 py-3 text-[13px] text-white">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>
          <span className="font-medium">Barracks lock</span>
          <span className="text-ink-secondary">
            {" "}· only linked Barracks apps can change agents; scheduled agents cannot
          </span>
        </span>
        <button
          type="button"
          onClick={makeCode}
          disabled={busy}
          className="rounded-lg border border-line px-3 py-1.5 font-medium hover:border-line-strong disabled:opacity-50"
        >
          {busy ? "Creating…" : "Link a Barracks app"}
        </button>
      </div>
      {code && (
        <p className="mt-3">
          Type this code in the Barracks within 10 minutes:{" "}
          <span className="font-mono text-[18px] tracking-[0.2em]">{code}</span>
        </p>
      )}
      {error && <p role="alert" className="mt-3 text-red-300">Couldn&apos;t complete that: {error.message}</p>}
      {active.length > 0 && (
        <ul className="mt-3 space-y-1">
          {active.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3">
              <span>
                {a.label} <span className="text-ink-secondary">· linked {when(a.created_at)} · last used {when(a.last_used_at)}</span>
              </span>
              <button type="button" onClick={() => unlink(a.id)} className="text-ink-secondary hover:text-white">
                Unlink
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
