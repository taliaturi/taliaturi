import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { readStored, writeStored } from "../../lib/storage";
import { generateCode, LANGUAGES, type CodeLanguage, type CodeQuery } from "./codegen";

const LANGUAGE_KEY = "taliaturi.codeLanguage";
const PROGRAM_KEY = "taliaturi.codeProgram";

function storedLanguage(): CodeLanguage {
  const stored = readStored(LANGUAGE_KEY);
  return LANGUAGES.some((language) => language.id === stored) ? (stored as CodeLanguage) : "node";
}

interface CodeDialogProps {
  query: CodeQuery;
  onClose: () => void;
}

// The query as code for a driver, to copy into a program.
export function CodeDialog({ query, onClose }: CodeDialogProps) {
  const [language, setLanguage] = useState<CodeLanguage>(storedLanguage);
  const [program, setProgram] = useState(() => readStored(PROGRAM_KEY) !== "false");
  const [copied, setCopied] = useState(false);
  const code = generateCode(query, language, program);

  const choose = (next: CodeLanguage) => {
    setLanguage(next);
    setCopied(false);
    writeStored(LANGUAGE_KEY, next);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="Code for this query"
      description={`The ${query.kind === "find" ? "filter and sort" : "pipeline"} on ${query.database}.${query.collection}, for the official driver. The connection string is read from MONGODB_URI, so no password goes in the code.`}
    >
      <div className="flex items-center gap-2 border-b px-5 py-2 text-xs">
        <div className="flex rounded-md border p-0.5" role="group" aria-label="Language">
          {LANGUAGES.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={language === option.id}
              onClick={() => choose(option.id)}
              className={cn(
                "rounded px-2 py-0.5",
                language === option.id ? "bg-selected text-fg" : "text-muted hover:text-fg",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-muted">
          <input
            type="checkbox"
            checked={program}
            onChange={(event) => {
              setProgram(event.target.checked);
              setCopied(false);
              writeStored(PROGRAM_KEY, String(event.target.checked));
            }}
            className="accent-[var(--accent)]"
          />
          Whole program, with imports and connection
        </label>
        <span className="flex-1" />
        <Button
          variant="primary"
          className="h-7 text-xs"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(code)
              .then(() => setCopied(true))
              .catch(() => undefined)
          }
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre
        aria-label="Code"
        className="max-h-[60vh] overflow-auto px-5 py-3 font-mono text-xs leading-relaxed whitespace-pre text-fg"
      >
        {code}
      </pre>
    </Dialog>
  );
}
