import { TONES } from "../../lib/agentStatus";

export default function StatusLight({ tone, className = "" }) {
  return <span aria-hidden="true" className={`inline-block w-2.5 h-2.5 rounded-full shrink-0 ${TONES[tone]} ${className}`} />;
}
