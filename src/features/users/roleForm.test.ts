import { describe, expect, it } from "vitest";
import type { CustomRole } from "../../services/mongoApiService";
import {
  actionsOf,
  describePrivilege,
  groupsOf,
  roleProblem,
  summarizeRole,
  toDraft,
  toPrivileges,
  type RoleDraft,
} from "./roleForm";

const role: CustomRole = {
  name: "clerk",
  privileges: [
    {
      resource: { db: "shop", collection: "orders" },
      actions: [
        "find",
        "listCollections",
        "listIndexes",
        "collStats",
        "dbStats",
        "killCursors",
        "changeStream",
        "insert",
        "bypassDocumentValidation",
      ],
    },
    { resource: { cluster: true }, actions: ["serverStatus"] },
  ],
  roles: [{ role: "read", db: "crm" }],
  users: [],
};

describe("custom roles", () => {
  it("reads actions as groups and what is left", () => {
    expect(groupsOf(role.privileges[0].actions)).toEqual({
      groups: ["read", "insert"],
      extra: ["bypassDocumentValidation"],
    });
    expect(groupsOf(["find"])).toEqual({ groups: [], extra: ["find"] });
    expect(actionsOf(["insert", "remove"], " find, insert ,")).toEqual(["find", "insert", "remove"]);
  });

  it("edits what it can and keeps the rest unchanged", () => {
    const draft = toDraft(role, "shop");

    expect(draft.privileges[0]).toMatchObject({
      collection: "orders",
      groups: ["read", "insert"],
      extra: "bypassDocumentValidation",
      kept: null,
    });
    expect(draft.privileges[1].kept).toEqual(role.privileges[1]);

    const back = toPrivileges(draft, "shop");
    expect(back[0].resource).toEqual({ db: "shop", collection: "orders" });
    expect([...back[0].actions].sort()).toEqual([...role.privileges[0].actions].sort());
    expect(back[1]).toEqual(role.privileges[1]);
  });

  it("says what stops a role from being saved", () => {
    const draft = (changes: Partial<RoleDraft>): RoleDraft => ({
      name: "clerk",
      privileges: [],
      roles: [{ role: "read", db: "shop" }],
      ...changes,
    });
    const privilege = (groups: string[], extra = "") => ({ id: "p", collection: "", groups, extra, kept: null });

    expect(roleProblem(draft({}), [], true)).toBeNull();
    expect(roleProblem(draft({ name: "" }), [], true)).toBe("Enter a name for the role");
    expect(roleProblem(draft({ name: "ReadWrite" }), [], true)).toBe(
      "ReadWrite is the name of a role MongoDB has built in",
    );
    expect(roleProblem(draft({}), ["Clerk"], true)).toBe("A role named clerk already exists");
    expect(roleProblem(draft({}), ["clerk"], false)).toBeNull();
    expect(roleProblem(draft({ roles: [] }), [], true)).toBe(
      "Give the role at least one permission or one role to inherit",
    );
    expect(roleProblem(draft({ privileges: [privilege([])] }), [], true)).toBe(
      "Choose what the permission on the whole database allows",
    );
    expect(roleProblem(draft({ privileges: [privilege([], "drop table")] }), [], true)).toBe(
      '"drop table" is not an action MongoDB knows',
    );
  });

  it("sums up a role in one line, like the description of a built-in one", () => {
    expect(summarizeRole(role, "shop")).toBe(
      "Read documents, Add documents, bypassDocumentValidation on orders; serverStatus on the cluster; inherits read on crm",
    );
    expect(summarizeRole({ ...role, privileges: [], roles: [{ role: "read", db: "shop" }] }, "shop")).toBe(
      "Inherits read",
    );
  });

  it("describes permissions in words", () => {
    expect(describePrivilege(role.privileges[0], "shop")).toBe(
      "Read documents, Add documents, bypassDocumentValidation on orders",
    );
    expect(describePrivilege(role.privileges[1], "shop")).toBe("serverStatus on the cluster");
    expect(describePrivilege({ resource: { db: "shop", collection: "" }, actions: ["remove"] }, "shop")).toBe(
      "Delete documents on the whole database",
    );
    expect(describePrivilege({ resource: { db: "", collection: "" }, actions: ["find"] }, "admin")).toBe(
      "find on every database",
    );
  });
});
