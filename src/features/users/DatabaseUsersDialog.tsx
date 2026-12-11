import { ArrowLeft, Eye, EyeOff, KeyRound, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import {
  mongoApiService,
  type CustomRole,
  type RoleRef,
  type UserInfo,
  type UsersOverview,
} from "../../services/mongoApiService";
import { summarizeRole } from "./roleForm";
import {
  EMPTY_USER,
  newUserProblem,
  passwordProblem,
  PASSWORDS_DIFFER,
  roleChoices,
  roleKey,
  sameRoles,
  type UserDraft,
} from "./userForm";
import { Footer, RoleChecklist, RoleName } from "./roleParts";
import { RolesPanel } from "./RolesPanel";

type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "edit"; user: UserInfo }
  | { kind: "password"; user: UserInfo };

interface PasswordFieldsProps {
  password: string;
  confirm: string;
  visible: boolean;
  onChange: (password: string, confirm: string) => void;
  onToggleVisible: () => void;
  autoFocus?: boolean;
}

// A password typed twice, with one switch to show or hide both. That the two differ is said under them,
// once the second has been typed.
function PasswordFields({ password, confirm, visible, onChange, onToggleVisible, autoFocus }: PasswordFieldsProps) {
  return (
    <div>
      <div className="flex gap-2">
        <div className="min-w-0 flex-1">
          <Label htmlFor="user-password">Password</Label>
          <Input
            id="user-password"
            autoFocus={autoFocus}
            type={visible ? "text" : "password"}
            autoComplete="new-password"
            value={password}
            onChange={(event) => onChange(event.target.value, confirm)}
          />
        </div>
        <div className="min-w-0 flex-1">
          <Label htmlFor="user-confirm">Repeat password</Label>
          <Input
            id="user-confirm"
            type={visible ? "text" : "password"}
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => onChange(password, event.target.value)}
          />
        </div>
        <IconButton
          label={visible ? "Hide passwords" : "Show passwords"}
          className="mt-[22px] size-8"
          onClick={onToggleVisible}
        >
          {visible ? <EyeOff /> : <Eye />}
        </IconButton>
      </div>
      {confirm !== "" && password !== confirm && <p className="mt-1 text-xs text-danger">{PASSWORDS_DIFFER}</p>}
    </div>
  );
}

interface DatabaseUsersDialogProps {
  connectionId: string;
  database: string;
  onClose: () => void;
}

export function DatabaseUsersDialog({ connectionId, database, onClose }: DatabaseUsersDialogProps) {
  const [overview, setOverview] = useState<UsersOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "list" });
  // Name of the user whose removal is waiting for a second click.
  const [confirm, confirmDialog] = useConfirm();
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"users" | "roles">("users");
  const [customRoles, setCustomRoles] = useState<CustomRole[]>([]);
  const descriptions = Object.fromEntries(customRoles.map((role) => [role.name, summarizeRole(role, database)]));

  const [draft, setDraft] = useState<UserDraft>(EMPTY_USER);
  const [showPassword, setShowPassword] = useState(false);
  const [roles, setRoles] = useState<RoleRef[]>([]);
  const [newPassword, setNewPassword] = useState({ password: "", confirm: "" });

  const load = useCallback(async () => {
    setLoading(true);

    try {
      setOverview(await mongoApiService.listUsers(connectionId, database));
      setError(null);
      // What its own roles allow describes them where built-in roles show a description.
      setCustomRoles(await mongoApiService.listRoles(connectionId, database).catch(() => []));
    } catch (cause) {
      setError(errorMessage(cause, "Failed to load users"));
    } finally {
      setLoading(false);
    }
  }, [connectionId, database]);

  useEffect(() => {
    void load();
  }, [load]);

  const backToList = () => {
    setView({ kind: "list" });
    setError(null);
  };

  // Runs a change, then shows the refreshed list; on failure stays where it is with the reason.
  const apply = async (change: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);

    try {
      await change();
      setView({ kind: "list" });
      await load();
    } catch (cause) {
      setError(errorMessage(cause, fallback));
    } finally {
      setBusy(false);
    }
  };

  const users = overview?.users ?? [];
  const available = overview?.availableRoles ?? [];

  const openCreate = () => {
    setDraft(EMPTY_USER);
    setShowPassword(false);
    setError(null);
    setView({ kind: "create" });
  };

  const openEdit = (user: UserInfo) => {
    setRoles(user.roles);
    setError(null);
    setView({ kind: "edit", user });
  };

  const openPassword = (user: UserInfo) => {
    setNewPassword({ password: "", confirm: "" });
    setShowPassword(false);
    setError(null);
    setView({ kind: "password", user });
  };

  const newPasswordProblem = passwordProblem(newPassword.password, newPassword.confirm);

  const handleChangePassword = (event: FormEvent, user: UserInfo) => {
    event.preventDefault();
    if (newPasswordProblem) return;

    void apply(
      () => mongoApiService.changeUserPassword(connectionId, database, user.name, newPassword.password),
      "Failed to change the password",
    );
  };

  const createProblem = newUserProblem(draft, users.map((user) => user.name));
  const createUntouched = draft.name === "" && draft.password === "" && draft.roles.length === 0;

  const handleCreate = (event: FormEvent) => {
    event.preventDefault();
    if (createProblem) return;

    void apply(
      () => mongoApiService.createUser(connectionId, database, draft.name, draft.password, draft.roles),
      "Failed to create the user",
    );
  };

  const handleSaveRoles = (event: FormEvent, user: UserInfo) => {
    event.preventDefault();
    void apply(() => mongoApiService.updateUserRoles(connectionId, database, user.name, roles), "Failed to update the user");
  };

  // Deleting can't be undone: it asks first.
  const handleDrop = async (name: string) => {
    const deleted = await confirm({
      title: `Delete the user ${name}?`,
      description: `Whoever connects to ${database} as ${name} will be refused. A user can't be put back with its password.`,
      confirmLabel: "Delete user",
    });
    if (deleted) void apply(() => mongoApiService.dropUser(connectionId, database, name), "Failed to delete the user");
  };

  const errorLine = (
    <p className="min-h-5 text-xs break-words text-danger" role="status">
      {error}
    </p>
  );

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      title={
        view.kind === "create"
          ? "New user"
          : view.kind === "edit"
            ? `Roles of ${view.user.name}`
            : view.kind === "password"
              ? `New password for ${view.user.name}`
              : `Users and roles of ${database}`
      }
      description={
        view.kind === "list"
          ? "Users defined on this database, and roles that say what they are allowed to do."
          : `On the database ${database}.`
      }
    >
      {view.kind === "list" && (
        <div className="flex border-b px-5 text-xs" role="tablist">
          {(["users", "roles"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={`-mb-px border-b-2 px-3 py-1.5 ${tab === value ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg"}`}
            >
              {value === "users" ? "Users" : "Roles"}
            </button>
          ))}
        </div>
      )}

      {view.kind === "list" && tab === "roles" && (
        <RolesPanel
          connectionId={connectionId}
          database={database}
          grantable={available}
          descriptions={descriptions}
          onChanged={() => void load()}
          onClose={onClose}
        />
      )}

      {view.kind === "list" && tab === "users" && (
        <>
          <div className="space-y-2 px-5 py-4">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs text-muted">
                {overview ? `${users.length} ${users.length === 1 ? "user" : "users"}` : "Loading…"}
                {(loading || busy) && <LoaderCircle className="size-3.5 animate-spin text-subtle" />}
              </span>
              <span className="flex items-center gap-1">
                <IconButton label="Refresh" disabled={loading || busy} onClick={() => void load()}>
                  <RefreshCw />
                </IconButton>
                <Button className="h-7 px-2 text-xs" disabled={!overview || busy} onClick={openCreate}>
                  <Plus className="size-3.5" />
                  New user
                </Button>
              </span>
            </div>

            <div className="max-h-72 overflow-y-auto rounded-md border">
              {overview && users.length === 0 && (
                <p className="px-3 py-3 text-xs text-muted">No users are defined on this database.</p>
              )}
              {users.map((user) => (
                <div key={user.name} className="group flex items-start gap-2 border-b px-3 py-2 last:border-b-0">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2">
                      <span className="truncate font-medium">{user.name}</span>
                      {user.isCurrent && (
                        <span className="shrink-0 rounded border px-1.5 py-px text-xs text-muted">this connection</span>
                      )}
                    </p>
                    <p className="mt-1 flex flex-wrap gap-1">
                      {user.roles.length === 0 && <span className="text-xs text-subtle">No roles</span>}
                      {user.roles.map((role) => (
                        <span
                          key={roleKey(role)}
                          title={role.db === database ? descriptions[role.role] : undefined}
                          className="rounded border bg-app px-1.5 py-px"
                        >
                          <RoleName role={role} database={database} />
                        </span>
                      ))}
                    </p>
                  </div>
                  {
                    <span className="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                      <IconButton label={`Change password of ${user.name}`} disabled={busy} onClick={() => openPassword(user)}>
                        <KeyRound />
                      </IconButton>
                      <IconButton label={`Edit roles of ${user.name}`} disabled={busy} onClick={() => openEdit(user)}>
                        <Pencil />
                      </IconButton>
                      {/* Deleting the user in use would cut this connection off from the database. */}
                      {!user.isCurrent && (
                        <IconButton label={`Delete user ${user.name}`} disabled={busy} onClick={() => void handleDrop(user.name)}>
                          <Trash2 />
                        </IconButton>
                      )}
                    </span>
                  }
                </div>
              ))}
            </div>
            {errorLine}
          </div>
          <Footer>
            <Button variant="primary" data-close onClick={onClose}>
              Close
            </Button>
          </Footer>
        </>
      )}

      {view.kind === "create" && (
        <form onSubmit={handleCreate}>
          <div className="space-y-3 px-5 py-4">
            <div>
              <Label htmlFor="user-name">User name</Label>
              <Input
                id="user-name"
                autoFocus
                autoComplete="off"
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                spellCheck={false}
              />
            </div>
            <PasswordFields
              password={draft.password}
              confirm={draft.confirm}
              visible={showPassword}
              onChange={(password, confirm) => setDraft({ ...draft, password, confirm })}
              onToggleVisible={() => setShowPassword(!showPassword)}
            />
            <div>
              <Label>Roles</Label>
              <RoleChecklist
                database={database}
                choices={roleChoices(database, available, [])}
                selected={draft.roles}
                onChange={(next) => setDraft({ ...draft, roles: next })}
                descriptions={descriptions}
              />
            </div>
            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error ?? (createUntouched || createProblem === PASSWORDS_DIFFER ? null : createProblem)}
            </p>
          </div>
          <Footer>
            <Button variant="ghost" disabled={busy} onClick={backToList} className="mr-auto">
              <ArrowLeft className="size-3.5" />
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={createProblem !== null || busy}>
              {busy ? "Creating…" : "Create user"}
            </Button>
          </Footer>
        </form>
      )}

      {view.kind === "edit" && (
        <form onSubmit={(event) => handleSaveRoles(event, view.user)}>
          <div className="space-y-3 px-5 py-4">
            {view.user.isCurrent && (
              <p className="rounded-md border border-danger/40 px-3 py-2 text-xs text-danger">
                This is the user this connection is using. Removing a role here can lock you out of what you are doing.
              </p>
            )}
            <RoleChecklist
              database={database}
              choices={roleChoices(database, available, view.user.roles)}
              selected={roles}
              onChange={setRoles}
              descriptions={descriptions}
            />
            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error ?? (roles.length === 0 ? "Choose at least one role" : null)}
            </p>
          </div>
          <Footer>
            <Button variant="ghost" disabled={busy} onClick={backToList} className="mr-auto">
              <ArrowLeft className="size-3.5" />
              Back
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={roles.length === 0 || sameRoles(roles, view.user.roles) || busy}
            >
              {busy ? "Saving…" : "Save roles"}
            </Button>
          </Footer>
        </form>
      )}

      {view.kind === "password" && (
        <form onSubmit={(event) => handleChangePassword(event, view.user)}>
          <div className="space-y-3 px-5 py-4">
            {view.user.isCurrent && (
              <p className="rounded-md border border-danger/40 px-3 py-2 text-xs text-danger">
                This is the user this connection is using. After the change, edit the connection and enter the new
                password, or it will fail the next time it connects.
              </p>
            )}
            <PasswordFields
              autoFocus
              password={newPassword.password}
              confirm={newPassword.confirm}
              visible={showPassword}
              onChange={(password, confirm) => setNewPassword({ password, confirm })}
              onToggleVisible={() => setShowPassword(!showPassword)}
            />
            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error ??
                ((newPassword.password === "" && newPassword.confirm === "") || newPasswordProblem === PASSWORDS_DIFFER
                  ? null
                  : newPasswordProblem)}
            </p>
          </div>
          <Footer>
            <Button variant="ghost" disabled={busy} onClick={backToList} className="mr-auto">
              <ArrowLeft className="size-3.5" />
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={newPasswordProblem !== null || busy}>
              {busy ? "Saving…" : "Change password"}
            </Button>
          </Footer>
        </form>
      )}
      {confirmDialog}
    </Dialog>
  );
}
