import type { CustomRole, EJson, Privilege, RoleRef } from "../../services/mongoApiService";

// What a permission allows, in groups of the actions MongoDB needs for each.
export const ACTION_GROUPS: { id: string; label: string; actions: string[] }[] = [
  {
    id: "read",
    label: "Read documents",
    actions: ["find", "listCollections", "listIndexes", "collStats", "dbStats", "killCursors", "changeStream"],
  },
  { id: "insert", label: "Add documents", actions: ["insert"] },
  { id: "update", label: "Change documents", actions: ["update"] },
  { id: "remove", label: "Delete documents", actions: ["remove"] },
  { id: "indexes", label: "Create and drop indexes", actions: ["createIndex", "dropIndex", "listIndexes"] },
  {
    id: "collections",
    label: "Create, change and drop collections",
    actions: ["createCollection", "dropCollection", "collMod", "renameCollectionSameDB", "listCollections"],
  },
];

// A permission as the form edits it. Those on something other than this database or one of its
// collections (the cluster, every database…) are kept as they are.
export interface PrivilegeDraft {
  id: string;
  // The collection it applies to, or "" for the whole database.
  collection: string;
  groups: string[];
  // Actions beyond the groups, separated by commas.
  extra: string;
  // Set for a permission the form can't edit, which is sent back unchanged.
  kept: Privilege | null;
}

export interface RoleDraft {
  name: string;
  privileges: PrivilegeDraft[];
  roles: RoleRef[];
}

const isPlainResource = (resource: { [key: string]: EJson }, database: string) =>
  Object.keys(resource).length === 2 && resource.db === database && typeof resource.collection === "string";

// The groups whose actions are all there, and the actions none of them covers.
export function groupsOf(actions: string[]): { groups: string[]; extra: string[] } {
  const groups = ACTION_GROUPS.filter((group) => group.actions.every((action) => actions.includes(action)));
  const covered = new Set(groups.flatMap((group) => group.actions));

  return { groups: groups.map((group) => group.id), extra: actions.filter((action) => !covered.has(action)) };
}

export function actionsOf(groups: string[], extra: string): string[] {
  const chosen = ACTION_GROUPS.filter((group) => groups.includes(group.id)).flatMap((group) => group.actions);
  const typed = extra
    .split(",")
    .map((action) => action.trim())
    .filter(Boolean);

  return [...new Set([...chosen, ...typed])].sort();
}

export function toDraft(role: CustomRole | null, database: string): RoleDraft {
  if (!role) return { name: "", privileges: [], roles: [] };

  return {
    name: role.name,
    roles: role.roles,
    privileges: role.privileges.map((privilege) => {
      if (!isPlainResource(privilege.resource, database)) {
        return { id: crypto.randomUUID(), collection: "", groups: [], extra: "", kept: privilege };
      }
      const { groups, extra } = groupsOf(privilege.actions);
      return {
        id: crypto.randomUUID(),
        collection: privilege.resource.collection as string,
        groups,
        extra: extra.join(", "),
        kept: null,
      };
    }),
  };
}

export function toPrivileges(draft: RoleDraft, database: string): Privilege[] {
  return draft.privileges.map(
    (privilege) =>
      privilege.kept ?? {
        resource: { db: database, collection: privilege.collection.trim() },
        actions: actionsOf(privilege.groups, privilege.extra),
      },
  );
}

const BUILT_IN = ["read", "readwrite", "dbadmin", "dbowner", "useradmin", "root", "backup", "restore"];

// What stops the role from being saved, or null.
export function roleProblem(draft: RoleDraft, existing: string[], creating: boolean): string | null {
  const name = draft.name;

  if (creating) {
    if (name === "") return "Enter a name for the role";
    if (name !== name.trim()) return "A role name can't start or end with a space";
    if (name.startsWith("__") || name.includes("@")) return "A role name can't start with __ or contain @";
    if (BUILT_IN.includes(name.toLowerCase())) return `${name} is the name of a role MongoDB has built in`;
    if (existing.some((other) => other.toLowerCase() === name.toLowerCase()))
      return `A role named ${name} already exists`;
  }

  if (draft.privileges.length === 0 && draft.roles.length === 0) {
    return "Give the role at least one permission or one role to inherit";
  }

  const empty = draft.privileges.find(
    (privilege) => !privilege.kept && actionsOf(privilege.groups, privilege.extra).length === 0,
  );
  if (empty) return `Choose what the permission on ${empty.collection.trim() || "the whole database"} allows`;

  const odd = draft.privileges
    .flatMap((privilege) => (privilege.kept ? [] : actionsOf([], privilege.extra)))
    .find((action) => !/^[A-Za-z0-9]+$/.test(action));
  if (odd) return `"${odd}" is not an action MongoDB knows`;

  return null;
}

// One permission in words, e.g. "Read documents and Add documents on orders".
export function describePrivilege(privilege: Privilege, database: string): string {
  const resource = privilege.resource;
  const { groups, extra } = groupsOf(privilege.actions);
  const what = [
    ...ACTION_GROUPS.filter((group) => groups.includes(group.id)).map((group) => group.label),
    ...extra,
  ].join(", ");

  const where =
    resource.cluster === true
      ? "the cluster"
      : resource.anyResource === true
        ? "everything"
        : resource.db === ""
          ? resource.collection === ""
            ? "every database"
            : `every collection named ${String(resource.collection)}`
          : resource.db !== database
            ? `${String(resource.db)}${resource.collection ? `.${String(resource.collection)}` : ""}`
            : resource.collection === ""
              ? "the whole database"
              : String(resource.collection);

  return `${what} on ${where}`;
}

// What a custom role allows, in one line, for where built-in roles show their description.
export function summarizeRole(role: CustomRole, database: string): string {
  const inherited = role.roles.map((other) => (other.db === database ? other.role : `${other.role} on ${other.db}`));
  const parts = role.privileges.map((privilege) => describePrivilege(privilege, database));
  if (inherited.length > 0) parts.push(`inherits ${inherited.join(", ")}`);

  const summary = parts.join("; ");
  return summary.charAt(0).toUpperCase() + summary.slice(1);
}
