import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { Input, Label } from "../../components/ui/field";
import { serverFieldsProblem, writeServerFields, type ServerFields } from "./connectionOptions";

const checkboxClass = "size-3.5 accent-[var(--accent)]";

interface ServerFieldsFormProps {
  fields: ServerFields;
  connectionString: string;
  // The stand-in shown for a saved password, while it is still in the string.
  hiddenPassword: string | null;
  disabled: boolean;
  onChange: (connectionString: string) => void;
  // Fetches the saved password into the string, to show it.
  onReveal: () => Promise<void>;
}

// The connection string as separate fields, for whoever doesn't know its format by heart.
export function ServerFieldsForm({
  fields,
  connectionString,
  hiddenPassword,
  disabled,
  onChange,
  onReveal,
}: ServerFieldsFormProps) {
  const [showPassword, setShowPassword] = useState(false);
  const set = (change: Partial<ServerFields>) =>
    onChange(writeServerFields(connectionString, { ...fields, ...change }, hiddenPassword));

  const passwordHidden = hiddenPassword !== null && fields.password === hiddenPassword;
  const problem = connectionString.trim() ? serverFieldsProblem(fields) : null;

  const togglePassword = async () => {
    if (!showPassword && passwordHidden) await onReveal();
    setShowPassword(!showPassword);
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <div className="min-w-0 flex-1">
          <Label htmlFor="connection-host">{fields.srv ? "Cluster address" : "Host"}</Label>
          <Input
            id="connection-host"
            value={fields.host}
            // Characters that would end the address are left out, so that it stays a single address.
            onChange={(event) => set({ host: event.target.value.replace(/[\s/?#@,]/g, "") })}
            placeholder={fields.srv ? "cluster0.abcde.mongodb.net" : "localhost"}
            spellCheck={false}
            disabled={disabled}
            className="font-mono text-xs"
          />
        </div>
        {!fields.srv && (
          <div className="w-24 shrink-0">
            <Label htmlFor="connection-port">Port</Label>
            <Input
              id="connection-port"
              value={fields.port}
              onChange={(event) => set({ port: event.target.value.replace(/\D/g, "") })}
              placeholder="27017"
              inputMode="numeric"
              disabled={disabled}
              className="font-mono text-xs"
            />
          </div>
        )}
      </div>
      <label className="flex items-center gap-2 text-xs text-muted">
        <input
          type="checkbox"
          className={checkboxClass}
          checked={fields.srv}
          disabled={disabled}
          onChange={(event) => set({ srv: event.target.checked })}
        />
        DNS seed list (mongodb+srv://), as MongoDB Atlas gives
      </label>

      <div className="flex gap-2">
        <div className="min-w-0 flex-1">
          <Label htmlFor="connection-username">User name</Label>
          <Input
            id="connection-username"
            value={fields.username}
            onChange={(event) => set({ username: event.target.value })}
            placeholder="None"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
          />
        </div>
        <div className="min-w-0 flex-1">
          <Label htmlFor="connection-password">Password</Label>
          <div className="relative">
            <Input
              id="connection-password"
              type={showPassword ? "text" : "password"}
              value={fields.password}
              onChange={(event) => set({ password: event.target.value })}
              // The saved password stands in as dots: typing replaces it at once.
              onFocus={(event) => passwordHidden && event.currentTarget.select()}
              autoComplete="new-password"
              disabled={disabled}
              className="pr-8"
            />
            <button
              type="button"
              title={showPassword ? "Hide the password" : "Show the password"}
              aria-label={showPassword ? "Hide the password" : "Show the password"}
              disabled={disabled}
              onClick={() => void togglePassword()}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 text-subtle hover:text-fg disabled:opacity-50 [&_svg]:size-3.5"
            >
              {showPassword ? <EyeOff /> : <Eye />}
            </button>
          </div>
        </div>
      </div>
      {passwordHidden && (
        <p className="-mt-1 text-xs text-subtle">The saved password is kept. Type over it to change it.</p>
      )}

      <div>
        <Label htmlFor="connection-auth-source">Authentication database</Label>
        <Input
          id="connection-auth-source"
          value={fields.authSource}
          onChange={(event) => set({ authSource: event.target.value })}
          placeholder="admin"
          spellCheck={false}
          disabled={disabled}
          className="font-mono text-xs"
        />
        <p className="mt-1.5 text-xs text-subtle">Where the user was created. Leave it empty for the default.</p>
      </div>

      {problem ? (
        <p className="text-xs text-danger">{problem}</p>
      ) : (
        connectionString.trim() && (
          <p className="text-xs break-all text-subtle">
            Connection string:{" "}
            <span className="font-mono">
              {fields.password
                ? writeServerFields(connectionString, { ...fields, password: "****" })
                : connectionString}
            </span>
          </p>
        )
      )}
    </div>
  );
}
