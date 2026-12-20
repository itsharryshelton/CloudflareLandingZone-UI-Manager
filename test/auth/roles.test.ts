import { describe, expect, it } from "vitest";
import { parseList, resolveRole, type RoleVars } from "../../src/worker/auth/roles";

const vars = (o: Partial<RoleVars> = {}): RoleVars => ({
  ADMIN_GROUPS: "",
  ADMIN_EMAILS: "",
  READ_GROUPS: "",
  READ_EMAILS: "",
  ...o,
});

describe("parseList", () => {
  it("trims, lowercases and drops empties", () => {
    expect([...parseList(" A@x.com , ,b@X.com,, ")]).toEqual(["a@x.com", "b@x.com"]);
    expect(parseList("").size).toBe(0);
    expect(parseList(undefined).size).toBe(0);
  });
});

describe("resolveRole", () => {
  const configured = vars({
    ADMIN_EMAILS: "boss@example.com, Root@Example.com",
    ADMIN_GROUPS: "11111111-aaaa-bbbb-cccc-000000000001, platform-admins@example.com",
    READ_EMAILS: "auditor@example.com",
    READ_GROUPS: "readers@example.com",
  });

  it.each<[string, string, string[], "admin" | "reader" | null]>([
    ["admin by email", "boss@example.com", [], "admin"],
    ["admin by email, case-insensitive", "ROOT@example.COM", [], "admin"],
    ["admin by group id", "x@example.com", ["11111111-AAAA-bbbb-cccc-000000000001"], "admin"],
    ["admin by group email", "x@example.com", ["Platform-Admins@example.com"], "admin"],
    ["admin wins over reader", "auditor@example.com", ["platform-admins@example.com"], "admin"],
    ["reader by email", "auditor@example.com", [], "reader"],
    ["reader by group", "x@example.com", ["other", "READERS@example.com"], "reader"],
    ["no match", "x@example.com", ["other"], null],
    ["no match, no groups", "x@example.com", [], null],
  ])("%s", (_name, email, groups, expected) => {
    expect(resolveRole(email, groups, configured)).toBe(expected);
  });

  it("everyone is a reader when no read lists are set", () => {
    expect(resolveRole("anyone@example.com", [], vars())).toBe("reader");
    expect(resolveRole("anyone@example.com", [], vars({ ADMIN_EMAILS: "boss@example.com" }))).toBe("reader");
    expect(resolveRole("boss@example.com", [], vars({ ADMIN_EMAILS: "boss@example.com" }))).toBe("admin");
  });

  it("read groups only: non-members are refused", () => {
    const v = vars({ READ_GROUPS: "g1" });
    expect(resolveRole("a@x.com", ["g1"], v)).toBe("reader");
    expect(resolveRole("a@x.com", ["g2"], v)).toBeNull();
  });

  it("read emails only: others are refused", () => {
    const v = vars({ READ_EMAILS: "a@x.com" });
    expect(resolveRole("A@X.com", [], v)).toBe("reader");
    expect(resolveRole("b@x.com", ["anything"], v)).toBeNull();
  });

  it("whitespace-only lists count as empty", () => {
    expect(resolveRole("a@x.com", [], vars({ READ_EMAILS: " , ", READ_GROUPS: " " }))).toBe("reader");
  });

  it("tolerates missing vars", () => {
    expect(resolveRole("a@x.com", [], {} as RoleVars)).toBe("reader");
  });

  it("an empty email never matches", () => {
    expect(resolveRole("", [], vars({ READ_EMAILS: "a@x.com" }))).toBeNull();
  });
});
