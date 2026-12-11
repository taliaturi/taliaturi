import { cn } from "../../lib/cn";
import type { Environment } from "../../services/mongoApiService";

export const ENVIRONMENTS: { id: Environment; label: string }[] = [
  { id: "none", label: "Not set" },
  { id: "development", label: "Development" },
  { id: "test", label: "Test" },
  { id: "production", label: "Production" },
];

const BADGE: Record<Exclude<Environment, "none">, { text: string; className: string }> = {
  development: { text: "DEV", className: "border-accent/50 text-accent" },
  test: { text: "TEST", className: "border-warning/60 text-warning" },
  production: { text: "PROD", className: "border-danger bg-danger text-white" },
};

// A short tag telling environments apart wherever a connection's name appears.
export function EnvironmentBadge({ environment, className }: { environment: Environment; className?: string }) {
  if (environment === "none") return null;

  const badge = BADGE[environment];

  return (
    <span
      title={ENVIRONMENTS.find((entry) => entry.id === environment)?.label}
      className={cn(
        "shrink-0 rounded border px-1 py-px font-sans text-[11px] leading-none font-semibold tracking-wide",
        badge.className,
        className,
      )}
    >
      {badge.text}
    </span>
  );
}
