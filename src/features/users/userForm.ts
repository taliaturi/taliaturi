import type { RoleRef } from "../../services/mongoApiService";

// One-line explanations of MongoDB's built-in roles. Custom roles have none.
export const ROLE_DESCRIPTION: Record<string, string> = {
  read: "Read the data of this database",
  readWrite: "Read and change the data of this database",
  dbAdmin: "Manage collections and indexes, without access to the data",
  userAdmin: "Manage the users and roles of this database",
  dbOwner: "Everything on this database: data, administration and users",
  readAnyDatabase: "Read the data of every database",
  readWriteAnyDatabase: "Read and change the data of every database",
  dbAdminAnyDatabase: "Manage collections and indexes of every database",
  userAdminAnyDatabase: "Manage users and roles of every database",
  clusterMonitor: "Read-only access to monitoring information",
  clusterManager: "Manage and monitor the cluster",
  hostManager: "Monitor and manage servers",
  clusterAdmin: "Full administration of the cluster",
  backup: "Back up data",
  restore: "Restore data from backups",
  root: "Unrestricted access to everything",
};

export const roleKey = (role: RoleRef) => `${role.db}\u0000${role.role}`;

// What the role checklist offers: the roles that can be granted on `database`, followed by any role
// the user already holds that is not among them (granted on another database, or no longer listed),
// so that saving never drops a role just because it wasn't shown.
export function roleChoices(database: string, available: string[], held: RoleRef[]): RoleRef[] {
  const choices = available.map((role) => ({ role, db: database }));
  const known = new Set(choices.map(roleKey));

  return [...choices, ...held.filter((role) => !known.has(roleKey(role)))];
}

export function sameRoles(a: RoleRef[], b: RoleRef[]): boolean {
  const keys = new Set(a.map(roleKey));
  return a.length === b.length && b.every((role) => keys.has(roleKey(role)));
}

export function toggleRole(roles: RoleRef[], role: RoleRef): RoleRef[] {
  const key = roleKey(role);

  return roles.some((other) => roleKey(other) === key)
    ? roles.filter((other) => roleKey(other) !== key)
    : [...roles, role];
}

export interface UserDraft {
  name: string;
  password: string;
  confirm: string;
  roles: RoleRef[];
}

export const EMPTY_USER: UserDraft = { name: "", password: "", confirm: "", roles: [] };

export const PASSWORDS_DIFFER = "The two passwords don't match";

// Explains what is wrong with a password typed twice, or returns null when it can be used.
export function passwordProblem(password: string, confirm: string): string | null {
  if (password === "") return "Enter a password";
  if (password !== confirm) return PASSWORDS_DIFFER;

  return null;
}

// Explains what stops the user from being created, or returns null when the draft is ready.
export function newUserProblem(draft: UserDraft, existingNames: string[]): string | null {
  if (draft.name === "") return "Enter a user name";
  if (draft.name !== draft.name.trim()) return "A user name can't start or end with a space";
  if (existingNames.includes(draft.name)) return `A user named "${draft.name}" already exists on this database`;

  const password = passwordProblem(draft.password, draft.confirm);
  if (password) return password;

  if (draft.roles.length === 0) return "Choose at least one role";

  return null;
}
