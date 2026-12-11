import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { classify } from "../../lib/ejson";
import { formatShell } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";
import { decode, describeSize, FORMAT_LABELS, type Decoded } from "./longValue";
import { LOCALE } from "../../lib/format";

interface LongValueDialogProps {
  field: string;
  value: EJson;
  onClose: () => void;
}

function DecodedView({ decoded }: { decoded: Decoded }) {
  const block = "rounded border bg-app p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all";
  switch (decoded.format) {
    case "jwt":
      return (
        <div className="space-y-2">
          <p className="text-muted">Header</p>
          <pre className={block}>{JSON.stringify(decoded.header, null, 2)}</pre>
          <p className="text-muted">Claims</p>
          <pre className={block}>{JSON.stringify(decoded.payload, null, 2)}</pre>
          {decoded.times.length > 0 && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-muted">
              {decoded.times.map(({ claim, at }) => (
                <div key={claim} className="contents">
                  <dt className="font-mono">{claim}</dt>
                  <dd className="text-fg">
                    {new Date(at).toLocaleString(LOCALE)}
                    {claim === "exp" && (Date.parse(at) < Date.now() ? " (expired)" : " (still valid)")}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <p className="text-subtle">The signature is shown as stored, not checked.</p>
        </div>
      );
    case "url":
      return (
        <table className="w-full">
          <tbody>
            {decoded.parameters.map(([name, value], index) => (
              <tr key={`${name}:${index}`} className="border-b align-top">
                <td className="py-1 pr-3 font-mono text-muted">{name}</td>
                <td className="py-1 font-mono break-all">{value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    default:
      return <pre className={block}>{decoded.text}</pre>;
  }
}

// A value too long for its cell, whole: wrapped or not, and decoded when it holds a token, JSON or Base64.
export function LongValueDialog({ field, value, onClose }: LongValueDialogProps) {
  const classified = classify(value);
  const text = classified.kind === "scalar" ? classified.text : formatShell(value);
  const decoded = typeof value === "string" ? decode(value) : null;
  const [view, setView] = useState<"stored" | "decoded">(decoded ? "decoded" : "stored");
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);

  return (
    <Dialog open onClose={onClose} wide title={field} description={describeSize(text)}>
      <div className="flex items-center gap-2 border-b px-5 py-2 text-xs">
        {decoded && (
          <div className="flex rounded-md border p-0.5" role="group" aria-label="View">
            {(["decoded", "stored"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={view === option}
                onClick={() => setView(option)}
                className={cn(
                  "rounded px-2 py-0.5",
                  view === option ? "bg-selected text-fg" : "text-muted hover:text-fg",
                )}
              >
                {option === "decoded" ? `As ${FORMAT_LABELS[decoded.format]}` : "As stored"}
              </button>
            ))}
          </div>
        )}
        {view === "stored" && (
          <label className="flex cursor-pointer items-center gap-1.5 text-muted">
            <input
              type="checkbox"
              checked={wrap}
              onChange={(event) => setWrap(event.target.checked)}
              className="accent-[var(--accent)]"
            />
            Wrap lines
          </label>
        )}
        <span className="flex-1" />
        <Button
          className="h-7 text-xs"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(text)
              .then(() => setCopied(true))
              .catch(() => undefined)
          }
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <div className="max-h-[65vh] overflow-auto p-5 text-xs">
        {view === "decoded" && decoded ? (
          <DecodedView decoded={decoded} />
        ) : (
          <pre
            aria-label="Value"
            className={cn(
              "font-mono text-xs leading-relaxed",
              wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
            )}
          >
            {text}
          </pre>
        )}
      </div>
    </Dialog>
  );
}
