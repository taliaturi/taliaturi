import { describe, expect, it } from "vitest";
import {
  EMPTY_USER,
  newUserProblem,
  passwordProblem,
  roleChoices,
  sameRoles,
  toggleRole,
  type UserDraft,
} from "./userForm";

const role = (name: string, db = "shop") => ({ role: name, db });

describe("roleChoices", () => {
  it("offers the roles of the database", () => {
    expect(roleChoices("shop", ["read", "readWrite"], [])).toEqual([role("read"), role("readWrite")]);
  });

  it("keeps roles the user holds elsewhere, without repeating the ones already offered", () => {
    const held = [role("read"), role("readWrite", "crm"), role("legacyRole")];

    expect(roleChoices("shop", ["read", "readWrite"], held)).toEqual([
      role("read"),
      role("readWrite"),
      role("readWrite", "crm"),
      role("legacyRole"),
    ]);
  });
});

describe("sameRoles", () => {
  it("ignores order and tells databases apart", () => {
    expect(sameRoles([role("read"), role("dbAdmin")], [role("dbAdmin"), role("read")])).toBe(true);
    expect(sameRoles([role("read")], [role("read", "crm")])).toBe(false);
    expect(sameRoles([role("read")], [role("read"), role("dbAdmin")])).toBe(false);
    expect(sameRoles([], [])).toBe(true);
  });
});

describe("toggleRole", () => {
  it("adds a missing role and removes a present one", () => {
    expect(toggleRole([role("read")], role("dbAdmin"))).toEqual([role("read"), role("dbAdmin")]);
    expect(toggleRole([role("read"), role("dbAdmin")], role("read"))).toEqual([role("dbAdmin")]);
    expect(toggleRole([role("read")], role("read", "crm"))).toEqual([role("read"), role("read", "crm")]);
  });
});

describe("passwordProblem", () => {
  it("needs the same non-empty password twice", () => {
    expect(passwordProblem("s3cret", "s3cret")).toBeNull();
    expect(passwordProblem("", "")).toMatch(/Enter a password/);
    expect(passwordProblem("s3cret", "s3cre")).toMatch(/don't match/);
    expect(passwordProblem("s3cret", "S3cret")).toMatch(/don't match/);
  });
});

describe("newUserProblem", () => {
  const ready: UserDraft = { name: "ada", password: "s3cret", confirm: "s3cret", roles: [role("read")] };

  it("accepts a complete draft", () => {
    expect(newUserProblem(ready, ["grace"])).toBeNull();
  });

  it("explains what is missing, one thing at a time", () => {
    expect(newUserProblem(EMPTY_USER, [])).toMatch(/user name/);
    expect(newUserProblem({ ...ready, name: " ada" }, [])).toMatch(/start or end with a space/);
    expect(newUserProblem(ready, ["ada"])).toMatch(/already exists/);
    expect(newUserProblem({ ...ready, password: "", confirm: "" }, [])).toMatch(/Enter a password/);
    expect(newUserProblem({ ...ready, confirm: "s3cre" }, [])).toMatch(/don't match/);
    expect(newUserProblem({ ...ready, roles: [] }, [])).toMatch(/at least one role/);
  });

  it("treats user names as case sensitive, like MongoDB does", () => {
    expect(newUserProblem(ready, ["Ada"])).toBeNull();
  });
});
