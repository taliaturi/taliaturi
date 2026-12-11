import { open } from "@tauri-apps/plugin-dialog";
import { ChevronRight, FolderOpen, KeyRound, ShieldCheck } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Input, Label } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import type { SshSettings } from "../../services/mongoApiService";
import { firstServer, readTls, writeTls, type TlsOptions } from "./connectionOptions";

const checkboxClass = "size-3.5 accent-[var(--accent)]";

async function chooseFile(title: string, extensions: string[] | null): Promise<string | null> {
  const chosen = await open({
    title,
    multiple: false,
    directory: false,
    filters: extensions ? [{ name: "Certificates and keys", extensions }] : undefined,
  }).catch(() => null);
  return typeof chosen === "string" ? chosen : null;
}

function Section({
  title,
  summary,
  open: initiallyOpen,
  children,
}: {
  title: string;
  summary: string;
  open: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);

  // Settings loaded after the dialog opened open their section too.
  useEffect(() => {
    if (initiallyOpen) setExpanded(true);
  }, [initiallyOpen]);

  return (
    <div className="rounded-md border">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs"
      >
        <ChevronRight className={cn("size-3.5 text-subtle transition-transform", expanded && "rotate-90")} />
        <span className="font-medium">{title}</span>
        <span className="min-w-0 flex-1 truncate text-right text-subtle">{summary}</span>
      </button>
      {expanded && <div className="space-y-3 border-t px-3 py-3 text-xs">{children}</div>}
    </div>
  );
}

function FileField({
  id,
  label,
  value,
  placeholder,
  extensions,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  extensions: string[] | null;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          className="h-8 min-w-0 flex-1 font-mono text-xs"
        />
        <Button
          type="button"
          className="h-8"
          onClick={() => void chooseFile(label, extensions).then((path) => path && onChange(path))}
        >
          <FolderOpen className="size-3.5" />
          Choose…
        </Button>
      </div>
    </div>
  );
}

interface SshSectionProps {
  // null while the connection doesn't go through a tunnel.
  ssh: SshSettings | null;
  secret: string;
  // True while `secret` is the placeholder of a saved password or passphrase.
  secretHidden: boolean;
  connectionString: string;
  onChange: (ssh: SshSettings | null) => void;
  onSecretChange: (secret: string) => void;
  // Settings to start from when the tunnel is turned on.
  initial: SshSettings;
}

export function SshSection({
  ssh,
  secret,
  secretHidden,
  connectionString,
  onChange,
  onSecretChange,
  initial,
}: SshSectionProps) {
  const target = firstServer(connectionString);
  // The recorded key belongs to one server: another address forgets it.
  const update = (changes: Partial<SshSettings>) =>
    ssh &&
    onChange({
      ...ssh,
      ...changes,
      hostKey: "host" in changes || "port" in changes ? null : (changes.hostKey ?? ssh.hostKey),
    });

  return (
    <Section
      title="SSH tunnel"
      summary={ssh ? `through ${ssh.username || "…"}@${ssh.host || "…"}:${ssh.port}` : "Not used"}
      open={ssh !== null}
    >
      <label className="flex cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          className={checkboxClass}
          checked={ssh !== null}
          onChange={(event) => onChange(event.target.checked ? initial : null)}
        />
        Connect through an SSH server
      </label>

      {ssh && (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-2">
            <div className="space-y-1">
              <Label htmlFor="ssh-host">SSH server</Label>
              <Input
                id="ssh-host"
                value={ssh.host}
                placeholder="bastion.example.com"
                onChange={(event) => update({ host: event.target.value })}
                spellCheck={false}
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ssh-port">Port</Label>
              <Input
                id="ssh-port"
                inputMode="numeric"
                value={String(ssh.port)}
                onChange={(event) => update({ port: Number(event.target.value.replace(/\D/g, "")) || 0 })}
                className="h-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="ssh-user">User name</Label>
            <Input
              id="ssh-user"
              value={ssh.username}
              autoComplete="off"
              onChange={(event) => update({ username: event.target.value })}
              spellCheck={false}
              className="h-8 font-mono text-xs"
            />
          </div>

          <div className="flex gap-4">
            {(["password", "key"] as const).map((method) => (
              <label key={method} className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="ssh-method"
                  checked={ssh.method === method}
                  onChange={() => {
                    update({ method });
                    // A password and a passphrase are different secrets.
                    onSecretChange("");
                  }}
                  className="accent-[var(--accent)]"
                />
                {method === "password" ? "Password" : "Private key"}
              </label>
            ))}
          </div>

          {ssh.method === "key" && (
            <FileField
              id="ssh-key"
              label="Private key file"
              value={ssh.keyPath ?? ""}
              placeholder="e.g. C:\Users\you\.ssh\id_ed25519"
              extensions={null}
              onChange={(keyPath) => update({ keyPath })}
            />
          )}

          <div className="space-y-1">
            <Label htmlFor="ssh-secret">
              {ssh.method === "password" ? "Password" : "Passphrase of the key (if it has one)"}
            </Label>
            <Input
              id="ssh-secret"
              type="password"
              autoComplete="new-password"
              value={secret}
              onFocus={() => secretHidden && onSecretChange("")}
              onChange={(event) => onSecretChange(event.target.value)}
              className="h-8 text-xs"
            />
            {secretHidden && (
              <p className="text-subtle">Saved and hidden. Leave it to keep it, or type over it to change it.</p>
            )}
          </div>

          <p className="flex items-start gap-1.5 text-muted">
            <KeyRound className="mt-px size-3.5 shrink-0" />
            {ssh.hostKey ? (
              <span className="min-w-0 break-all">
                The SSH server's key is recorded ({ssh.hostKey}); a different one will be refused.{" "}
                <button type="button" className="text-fg underline" onClick={() => update({ hostKey: null })}>
                  Forget it
                </button>
              </span>
            ) : (
              <span>The SSH server's key is recorded the first time it is reached, and checked from then on.</span>
            )}
          </p>
          {target && (
            <p className="text-subtle">
              From the SSH server, Taliaturi reaches <span className="font-mono">{target.server}</span> directly
              {target.others > 0 && `, the first of the ${target.others + 1} servers of the connection string`}. For a
              replica set, put its primary first.
            </p>
          )}
        </>
      )}
    </Section>
  );
}

interface TlsSectionProps {
  connectionString: string;
  onChange: (connectionString: string) => void;
}

// TLS options kept in the connection string itself, so that it stays the one place they live.
export function TlsSection({ connectionString, onChange }: TlsSectionProps) {
  const tls = readTls(connectionString);
  const update = (changes: Partial<TlsOptions>) => onChange(writeTls(connectionString, { ...tls, ...changes }));

  return (
    <Section
      title="TLS"
      summary={tls.enabled ? (tls.allowInvalidCertificates ? "On, any certificate accepted" : "On") : "Off"}
      open={tls.caFile !== "" || tls.certificateKeyFile !== "" || tls.allowInvalidCertificates}
    >
      <label className="flex cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          className={checkboxClass}
          checked={tls.enabled}
          onChange={(event) => update({ enabled: event.target.checked })}
        />
        <ShieldCheck className="size-3.5 text-muted" />
        Encrypt the connection with TLS
      </label>

      {tls.enabled && (
        <>
          <FileField
            id="tls-ca"
            label="Certificate authority (optional)"
            value={tls.caFile}
            placeholder="Needed when the server's certificate isn't signed by a public authority"
            extensions={["pem", "crt", "cer"]}
            onChange={(caFile) => update({ caFile })}
          />
          <FileField
            id="tls-client"
            label="Client certificate and key (optional)"
            value={tls.certificateKeyFile}
            placeholder="Needed when the server asks clients for a certificate"
            extensions={["pem"]}
            onChange={(certificateKeyFile) => update({ certificateKeyFile })}
          />
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              className={cn(checkboxClass, "mt-0.5")}
              checked={tls.allowInvalidCertificates}
              onChange={(event) => update({ allowInvalidCertificates: event.target.checked })}
            />
            <span>
              Accept any certificate
              <span className="block text-subtle">
                For testing only: anyone in between could read and change the data.
              </span>
            </span>
          </label>
        </>
      )}
      <p className="text-subtle">These options are written into the connection string above.</p>
    </Section>
  );
}
