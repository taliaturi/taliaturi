import { describe, expect, it } from "vitest";
import {
  EMPTY_SERVER,
  EMPTY_SSH,
  firstServer,
  maskedCaret,
  maskPassword,
  PASSWORD_MASK,
  readServerFields,
  readTls,
  serverFieldsProblem,
  sshProblem,
  unmaskEdit,
  writeServerFields,
  writeTls,
} from "./connectionOptions";

const none = { enabled: false, caFile: "", certificateKeyFile: "", allowInvalidCertificates: false };

describe("TLS options", () => {
  it("are read from the connection string", () => {
    expect(readTls("mongodb://db:27017")).toEqual(none);
    expect(readTls("mongodb://db/?ssl=true&tlsCAFile=C%3A%5Ccerts%5Cca.pem&TLSAllowInvalidCertificates=true")).toEqual({
      enabled: true,
      caFile: "C:\\certs\\ca.pem",
      certificateKeyFile: "",
      allowInvalidCertificates: true,
    });
    expect(readTls("mongodb+srv://cluster0.example.net").enabled).toBe(true);
  });

  it("are written back, keeping every other option", () => {
    expect(writeTls("mongodb://db:27017", { ...none, enabled: true, caFile: "C:\\ca.pem" })).toBe(
      "mongodb://db:27017/?tls=true&tlsCAFile=C%3A%5Cca.pem",
    );
    expect(writeTls("mongodb://db/shop?replicaSet=rs0&ssl=true&tlsCAFile=x", none)).toBe(
      "mongodb://db/shop?replicaSet=rs0",
    );
    expect(writeTls("mongodb://db/?tls=true", none)).toBe("mongodb://db/");
    expect(writeTls("mongodb+srv://c.example.net/?retryWrites=true", none)).toBe(
      "mongodb+srv://c.example.net/?retryWrites=true&tls=false",
    );
    expect(writeTls("mongodb://db", { ...none, enabled: true, allowInvalidCertificates: true, caFile: "  " })).toBe(
      "mongodb://db/?tls=true&tlsAllowInvalidCertificates=true",
    );
  });

  it("round-trip", () => {
    const tls = {
      enabled: true,
      caFile: "/etc/ssl/ca.pem",
      certificateKeyFile: "/home/ada/me.pem",
      allowInvalidCertificates: false,
    };
    expect(readTls(writeTls("mongodb://ada:p@db/?appName=x", tls))).toEqual(tls);
  });
});

describe("SSH tunnel settings", () => {
  const ssh = { ...EMPTY_SSH, host: "bastion.example.com", username: "ada" };

  it("say what is missing", () => {
    expect(sshProblem(ssh, "mongodb://db1")).toBeNull();
    expect(sshProblem({ ...ssh, host: " " }, "mongodb://db1")).toBe("Enter the address of the SSH server");
    expect(sshProblem({ ...ssh, port: 0 }, "mongodb://db1")).toBe("Enter the SSH server's port, usually 22");
    expect(sshProblem({ ...ssh, method: "key" }, "mongodb://db1")).toBe("Choose the private key file");
    expect(sshProblem(ssh, "mongodb+srv://c.example.net")).toContain("mongodb+srv");
  });

  it("name the server the tunnel leads to", () => {
    expect(firstServer("mongodb://ada:p@ss@db1:27018,db2,db3/shop?replicaSet=rs0")).toEqual({
      server: "db1:27018",
      others: 2,
    });
    expect(firstServer("mongodb://localhost")).toEqual({ server: "localhost", others: 0 });
    expect(firstServer("nonsense")).toBeNull();
  });
});

describe("server fields", () => {
  it("are read from the connection string", () => {
    expect(readServerFields("")).toEqual(EMPTY_SERVER);
    expect(readServerFields("mongodb://ann:p%40ss@db.local:27018/shop?authSource=admin&replicaSet=rs0")).toEqual({
      srv: false,
      host: "db.local",
      port: "27018",
      username: "ann",
      password: "p@ss",
      authSource: "admin",
    });
    expect(readServerFields("mongodb+srv://cluster0.example.net")).toEqual({
      ...EMPTY_SERVER,
      srv: true,
      host: "cluster0.example.net",
    });
    expect(readServerFields("mongodb://[::1]:27017")).toMatchObject({ host: "[::1]", port: "27017" });
    expect(readServerFields("mongodb://[::1]")).toMatchObject({ host: "[::1]", port: "" });
  });

  it("can't show several servers or another scheme", () => {
    expect(readServerFields("mongodb://a:27017,b:27017/?replicaSet=rs0")).toBeNull();
    expect(readServerFields("http://example.com")).toBeNull();
  });

  it("are written back, keeping the database and the other options", () => {
    const fields = readServerFields("mongodb://db:27017/shop?replicaSet=rs0&authSource=admin")!;
    expect(writeServerFields("mongodb://db:27017/shop?replicaSet=rs0&authSource=admin", { ...fields, port: "27020" })).toBe(
      "mongodb://db:27020/shop?replicaSet=rs0&authSource=admin",
    );
    expect(
      writeServerFields("mongodb://db/?tls=true", { ...EMPTY_SERVER, host: "db", username: "a b", password: "p@ss:/" }),
    ).toBe("mongodb://a%20b:p%40ss%3A%2F@db/?tls=true");
    expect(writeServerFields("", { ...EMPTY_SERVER, host: "localhost", port: "27017" })).toBe("mongodb://localhost:27017");
    expect(writeServerFields("mongodb://db/shop?authSource=admin", { ...EMPTY_SERVER, host: "db" })).toBe("mongodb://db/shop");
    expect(writeServerFields("mongodb://db", { ...EMPTY_SERVER, host: "db", authSource: "admin" })).toBe(
      "mongodb://db/?authSource=admin",
    );
    // An SRV address has no port.
    expect(writeServerFields("mongodb://x", { ...EMPTY_SERVER, srv: true, host: "c.example.net", port: "27017" })).toBe(
      "mongodb+srv://c.example.net",
    );
    expect(writeServerFields("mongodb://db", EMPTY_SERVER)).toBe("");
  });

  it("keep the stand-in for a saved password as it is", () => {
    const hidden = "••••••••";
    expect(writeServerFields("", { ...EMPTY_SERVER, host: "db", username: "ann", password: hidden }, hidden)).toBe(
      `mongodb://ann:${hidden}@db`,
    );
  });

  it("say what is missing or wrong", () => {
    expect(serverFieldsProblem(EMPTY_SERVER)).toMatch(/address/);
    expect(serverFieldsProblem({ ...EMPTY_SERVER, host: "a,b" })).toMatch(/host name/);
    expect(serverFieldsProblem({ ...EMPTY_SERVER, host: "db", port: "70000" })).toMatch(/port/);
    expect(serverFieldsProblem({ ...EMPTY_SERVER, host: "db", password: "x" })).toMatch(/user name/);
    expect(serverFieldsProblem({ ...EMPTY_SERVER, host: "db", port: "27017" })).toBeNull();
  });
});

describe("a connection string shown with its password masked", () => {
  const real = "mongodb://ada:s3cr%40t@db:27017/shop?authSource=admin";
  const shown = `mongodb://ada:${PASSWORD_MASK}@db:27017/shop?authSource=admin`;

  it("masks only the password, at the same length whatever its own", () => {
    expect(maskPassword(real)).toBe(shown);
    expect(maskPassword("mongodb+srv://ada:x@c.example.net/?retryWrites=true")).toBe(
      `mongodb+srv://ada:${PASSWORD_MASK}@c.example.net/?retryWrites=true`,
    );
    expect(maskPassword("mongodb://a:b@h1:1,h2:2/?replicaSet=rs0")).toBe(`mongodb://a:${PASSWORD_MASK}@h1:1,h2:2/?replicaSet=rs0`);
  });

  it("leaves a string without a password as it is", () => {
    for (const text of ["mongodb://localhost:27017", "mongodb://ada@db", "mongodb://ada:@db", "not a uri", ""]) {
      expect(maskPassword(text)).toBe(text);
    }
  });

  it("keeps the password through edits to the rest of the string", () => {
    expect(unmaskEdit(real, shown.replace("db:27017", "db2:27018"))).toBe(
      "mongodb://ada:s3cr%40t@db2:27018/shop?authSource=admin",
    );
    expect(unmaskEdit(real, `${shown}&tls=true`)).toBe(`${real}&tls=true`);
  });

  it("takes what is typed over the mask as the new password, and goes on adding to it", () => {
    const first = unmaskEdit(real, shown.replace(PASSWORD_MASK, "n"));
    expect(first).toBe("mongodb://ada:n@db:27017/shop?authSource=admin");
    // Shown masked again, the next key lands after the mask: it adds to the password.
    expect(unmaskEdit(first, maskPassword(first).replace(PASSWORD_MASK, `${PASSWORD_MASK}e`))).toBe(
      "mongodb://ada:ne@db:27017/shop?authSource=admin",
    );
    expect(unmaskEdit(real, shown.replace(PASSWORD_MASK, `x${PASSWORD_MASK}`))).toBe(
      "mongodb://ada:xs3cr%40t@db:27017/shop?authSource=admin",
    );
  });

  it("removes characters from the end for dots removed, down to an empty password", () => {
    expect(unmaskEdit(real, shown.replace(PASSWORD_MASK, "•••••••"))).toBe("mongodb://ada:s3cr%40@db:27017/shop?authSource=admin");
    expect(unmaskEdit(real, shown.replace(PASSWORD_MASK, ""))).toBe("mongodb://ada:@db:27017/shop?authSource=admin");
  });

  it("only keeps or replaces a saved password it doesn't know", () => {
    const saved = `mongodb://ada:${PASSWORD_MASK}@db/`;
    expect(unmaskEdit(saved, saved.replace("db/", "db2/"))).toBe(`mongodb://ada:${PASSWORD_MASK}@db2/`);
    expect(unmaskEdit(saved, saved.replace(PASSWORD_MASK, `${PASSWORD_MASK}x`))).toBe("mongodb://ada:x@db/");
    expect(unmaskEdit(saved, saved.replace(PASSWORD_MASK, "•••••••"))).toBe("mongodb://ada:@db/");
  });

  it("follows the password removed or the user changed", () => {
    expect(unmaskEdit(real, "mongodb://ada@db:27017/shop")).toBe("mongodb://ada@db:27017/shop");
    expect(unmaskEdit(real, shown.replace("ada", "bob"))).toBe("mongodb://bob:s3cr%40t@db:27017/shop?authSource=admin");
  });

  it("keeps the caret where the next key belongs", () => {
    // Typed over the mask: after the mask, for the next key to go on with the password.
    const typedN = shown.replace(PASSWORD_MASK, "n");
    const nAt = typedN.indexOf("n@") + 1;
    expect(maskedCaret(typedN, maskPassword(unmaskEdit(real, typedN)), nAt)).toBe(shown.indexOf("@"));

    // The @ typed at the end of a new string: after the @, not back before it.
    const typing = "mongodb://ada:s3cret@";
    expect(maskedCaret(typing, maskPassword(typing), typing.length)).toBe(maskPassword(typing).length);

    // Before the password, it stays; after it, it follows the text.
    expect(maskedCaret(shown, shown, 5)).toBe(5);
    expect(maskedCaret(`${shown}x`, `${shown}x`, shown.length + 1)).toBe(shown.length + 1);
  });
});
