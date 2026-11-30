// On/off switch with a 44px touch target.
export default function AgentSwitch({ checked, label, disabled, onChange }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="shrink-0 inline-flex items-center justify-end w-14 h-11 disabled:opacity-50"
    >
      <span className={`relative inline-block w-11 h-6 rounded-full transition-colors ${checked ? "bg-accent" : "bg-line-strong"}`}>
        <span
          className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-[#fff] shadow transition-transform ${
            checked ? "translate-x-5" : ""
          }`}
        />
      </span>
    </button>
  );
}
