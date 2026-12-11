import { ArrowLeft, Lock, LoaderCircle, Pencil, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Input, Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type CustomRole } from "../../services/mongoApiService";
import { checkboxClass, Footer, RoleChecklist, RoleName } from "./roleParts";
import {
  ACTION_GROUPS,
  describePrivilege,
  roleProblem,
  toDraft,
  toPrivileges,
  type PrivilegeDraft,
  type RoleDraft,
} from "./roleForm";
import { roleChoices, roleKey } from "./userForm";

interface RolesPanelProps {
  connectionId: string;
  database: string;
  // Roles that can be granted on this database, built-in and custom, offered for inheriting.
  grantable: string[];
  // What each custom role allows, by name, shown when choosing roles to inherit.
  descriptions: Record<string, string>;
  // Called after a change, so that the roles offered to users are read again.
  onChanged: () => void;
  onClose: () => void;
}

type View = { kind: "list" } | { kind: "edit"; role: CustomRole | null };

// The roles defined on a database: what each allows, in words, and a form to make or change one.
export function RolesPanel({ connectionId, database, grantable, descriptions, onChanged, onClose }: RolesPanelProps) {
  const [roles, setRoles] = useState<CustomRole[] | null>(null);
  const [collections, setCollections] = useState<string[]>([]);
  const [view, setView] = useState<View>({ kind: "list" });
  const [draft, setDraft] = useState<RoleDraft>(toDraft(null, database));
  const [confirm, confirmDialog] = useConfirm();
  // Deleting can't be undone: it asks first, saying who loses the role.
  const handleDrop = async (role: CustomRole) => {
    const deleted = await confirm({
      title: `Delete the role ${role.name}?`,
      description:
        role.users.length > 0
          ? `${role.users.join(", ")} will lose what it allows.`
          : "No user of this database has it.",
      confirmLabel: "Delete role",
    });
    if (deleted) {
      void apply(() => mongoApiService.dropRole(connectionId, database, role.name), "Failed to delete the role");
    }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRoles(await mongoApiService.listRoles(connectionId, database));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Failed to list the roles"));
    }
  }, [connectionId, database]);

  useEffect(() => {
    void load();
    mongoApiService
      .getCollections(connectionId, database)
      .then((items) => setCollections(items.map((item) => item.name)))
      .catch(() => {
        // Only suggestions.
      });
  }, [load, connectionId, database]);

  const apply = async (change: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await change();
      setView({ kind: "list" });
      await load();
      onChanged();
    } catch (cause) {
      setError(errorMessage(cause, fallback));
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (role: CustomRole | null) => {
    setDraft(toDraft(role, database));
    setError(null);
    setView({ kind: "edit", role });
  };

  const errorLine = (
    <p className="min-h-5 text-xs break-words text-danger" role="status">
      {error}
    </p>
  );

  if (view.kind === "edit") {
    const creating = view.role === null;
    const problem = roleProblem(
      draft,
      (roles ?? []).map((role) => role.name),
      creating,
    );
    // A role can't inherit itself; every other role of the database can be inherited.
    const choices = roleChoices(
      database,
      grantable.filter((role) => role !== view.role?.name),
      draft.roles,
    );

    const setPrivilege = (id: string, changes: Partial<PrivilegeDraft>) =>
      setDraft({
        ...draft,
        privileges: draft.privileges.map((privilege) =>
          privilege.id === id ? { ...privilege, ...changes } : privilege,
        ),
      });

    const handleSubmit = (event: FormEvent) => {
      event.preventDefault();
      if (problem) return;
      void apply(
        () =>
          mongoApiService.saveRole(
            connectionId,
            database,
            draft.name,
            toPrivileges(draft, database),
            draft.roles,
            creating,
          ),
        creating ? "Failed to create the role" : "Failed to change the role",
      );
    };

    return (
      <form onSubmit={handleSubmit}>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <button
            type="button"
            className="flex items-center gap-1 text-muted hover:text-fg"
            onClick={() => setView({ kind: "list" })}
          >
            <ArrowLeft className="size-3.5" />
            Roles
          </button>

          {creating ? (
            <div className="space-y-1">
              <Label htmlFor="role-name">Name</Label>
              <Input
                id="role-name"
                autoFocus
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                placeholder="e.g. orderClerk"
                spellCheck={false}
                className="h-8 font-mono text-xs"
              />
            </div>
          ) : (
            <p className="font-mono text-sm font-medium">{draft.name}</p>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium">Permissions</span>
              <Button
                type="button"
                variant="ghost"
                className="h-6 px-2 text-xs"
                onClick={() =>
                  setDraft({
                    ...draft,
                    privileges: [
                      ...draft.privileges,
                      { id: crypto.randomUUID(), collection: "", groups: ["read"], extra: "", kept: null },
                    ],
                  })
                }
              >
                <Plus className="size-3.5" />
                Add permission
              </Button>
            </div>
            {draft.privileges.length === 0 && (
              <p className="text-muted">None of its own: it allows only what the roles it inherits allow.</p>
            )}
            <datalist id="role-collections">
              {collections.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            {draft.privileges.map((privilege) => (
              <div key={privilege.id} className="space-y-2 rounded-md border px-3 py-2">
                <div className="flex items-center gap-2">
                  {privilege.kept ? (
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-muted">
                      <Lock className="size-3.5 shrink-0" />
                      <span className="truncate">{describePrivilege(privilege.kept, database)}</span>
                      <span className="shrink-0 text-subtle">kept as it is</span>
                    </span>
                  ) : (
                    <>
                      <span className="shrink-0 text-muted">On</span>
                      <Input
                        aria-label="Collection"
                        list="role-collections"
                        value={privilege.collection}
                        placeholder="every collection of the database"
                        onChange={(event) => setPrivilege(privilege.id, { collection: event.target.value })}
                        className="h-7 min-w-0 flex-1 font-mono text-xs"
                      />
                    </>
                  )}
                  <IconButton
                    label="Remove this permission"
                    onClick={() =>
                      setDraft({ ...draft, privileges: draft.privileges.filter((other) => other.id !== privilege.id) })
                    }
                  >
                    <X />
                  </IconButton>
                </div>
                {!privilege.kept && (
                  <>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                      {ACTION_GROUPS.map((group) => (
                        <label key={group.id} className="flex cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            className={checkboxClass}
                            checked={privilege.groups.includes(group.id)}
                            onChange={(event) =>
                              setPrivilege(privilege.id, {
                                groups: event.target.checked
                                  ? [...privilege.groups, group.id]
                                  : privilege.groups.filter((other) => other !== group.id),
                              })
                            }
                          />
                          {group.label}
                        </label>
                      ))}
                    </div>
                    <Input
                      aria-label="Other actions"
                      value={privilege.extra}
                      placeholder="Other actions, e.g. bypassDocumentValidation, collStats"
                      onChange={(event) => setPrivilege(privilege.id, { extra: event.target.value })}
                      spellCheck={false}
                      className="h-7 font-mono text-xs"
                    />
                  </>
                )}
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <span className="font-medium">Inherits</span>
            <p className="text-muted">Everything these roles allow, this one allows too.</p>
            <RoleChecklist
              database={database}
              choices={choices}
              selected={draft.roles}
              onChange={(next) => setDraft({ ...draft, roles: next })}
              descriptions={descriptions}
            />
          </div>

          <p className="min-h-5 break-words text-danger" role="status">
            {error ?? (creating && draft.name === "" && draft.privileges.length === 0 ? null : problem)}
          </p>
        </div>
        <Footer>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setView({ kind: "list" })}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={problem !== null || busy}>
            {busy && <LoaderCircle className="size-3.5 animate-spin" />}
            {creating ? "Create role" : "Save"}
          </Button>
        </Footer>
      </form>
    );
  }

  return (
    <>
      <div className="space-y-2 px-5 py-4">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-xs text-muted">
            {roles ? `${roles.length} ${roles.length === 1 ? "role" : "roles"} of its own` : "Loading…"}
            {busy && <LoaderCircle className="size-3.5 animate-spin text-subtle" />}
          </span>
          <Button className="h-7 px-2 text-xs" disabled={!roles || busy} onClick={() => openEdit(null)}>
            <Plus className="size-3.5" />
            New role
          </Button>
        </div>

        <div className="max-h-72 overflow-y-auto rounded-md border">
          {roles && roles.length === 0 && (
            <p className="px-3 py-3 text-xs text-muted">
              This database has only MongoDB's built-in roles. A role of your own can allow, for instance, reading one
              collection and adding documents to another.
            </p>
          )}
          {roles?.map((role) => (
            <div key={role.name} className="group flex items-start gap-2 border-b px-3 py-2 last:border-b-0">
              <div className="min-w-0 flex-1 space-y-1 text-xs">
                <p className="font-mono text-[13px] font-medium">{role.name}</p>
                {role.privileges.map((privilege, index) => (
                  <p key={index} className="text-muted">
                    {describePrivilege(privilege, database)}
                  </p>
                ))}
                {role.roles.length > 0 && (
                  <p className="flex flex-wrap items-center gap-1 text-muted">
                    Inherits
                    {role.roles.map((inherited) => (
                      <span key={roleKey(inherited)} className="rounded border bg-app px-1.5 py-px">
                        <RoleName role={inherited} database={database} />
                      </span>
                    ))}
                  </p>
                )}
                <p className="text-subtle">
                  {role.users.length === 0 ? "No user of this database has it." : `Held by ${role.users.join(", ")}.`}
                </p>
              </div>
              {
                <span className="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                  <IconButton label={`Edit role ${role.name}`} disabled={busy} onClick={() => openEdit(role)}>
                    <Pencil />
                  </IconButton>
                  <IconButton
                    label={`Delete role ${role.name}`}
                    disabled={busy}
                    onClick={() => void handleDrop(role)}
                  >
                    <Trash2 />
                  </IconButton>
                </span>
              }
            </div>
          ))}
        </div>
        {errorLine}
      </div>
      <Footer>
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      </Footer>
      {confirmDialog}
    </>
  );
}
