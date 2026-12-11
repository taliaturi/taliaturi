import type { SshSettings } from "../../services/mongoApiService";

// The TLS options of a connection string, as the form shows them.
export interface TlsOptions {
  enabled: boolean;
  // Certificate authority that signed the server's certificate, when it is not a public one.
  caFile: string;
  // This computer's certificate and key, for servers that ask clients for one.
  certificateKeyFile: string;
  // Accepts any certificate: for testing only.
  allowInvalidCertificates: boolean;
}

const TLS_KEYS = ["tls", "ssl", "tlscafile", "tlscertificatekeyfile", "tlsallowinvalidcertificates"];

function split(connectionString: string): { base: string; options: [string, string][] } {
  const question = connectionString.indexOf("?");
  if (question < 0) return { base: connectionString, options: [] };

  const options = connectionString
    .slice(question + 1)
    .split("&")
    .filter(Boolean)
    .map((pair): [string, string] => {
      const equals = pair.indexOf("=");
      return equals < 0 ? [pair, ""] : [pair.slice(0, equals), pair.slice(equals + 1)];
    });

  return { base: connectionString.slice(0, question), options };
}

const decode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

export function readTls(connectionString: string): TlsOptions {
  const { options } = split(connectionString);
  const value = (key: string) => options.find(([name]) => name.toLowerCase() === key)?.[1];

  return {
    enabled: value("tls") === "true" || value("ssl") === "true" || connectionString.startsWith("mongodb+srv://"),
    caFile: decode(value("tlscafile") ?? ""),
    certificateKeyFile: decode(value("tlscertificatekeyfile") ?? ""),
    allowInvalidCertificates: value("tlsallowinvalidcertificates") === "true",
  };
}

// The connection string with these TLS options in place of its own; other options are kept in order.
export function writeTls(connectionString: string, tls: TlsOptions): string {
  const { base, options } = split(connectionString);
  const kept = options.filter(([name]) => !TLS_KEYS.includes(name.toLowerCase()));
  const srv = connectionString.startsWith("mongodb+srv://");

  // mongodb+srv:// uses TLS unless told not to.
  if (tls.enabled && !srv) kept.push(["tls", "true"]);
  if (!tls.enabled && srv) kept.push(["tls", "false"]);
  if (tls.enabled) {
    if (tls.caFile.trim()) kept.push(["tlsCAFile", encodeURIComponent(tls.caFile.trim())]);
    if (tls.certificateKeyFile.trim())
      kept.push(["tlsCertificateKeyFile", encodeURIComponent(tls.certificateKeyFile.trim())]);
    if (tls.allowInvalidCertificates) kept.push(["tlsAllowInvalidCertificates", "true"]);
  }

  if (kept.length === 0) return base;
  const path = base.slice(base.indexOf("://") + 3).includes("/") ? base : `${base}/`;
  return `${path}?${kept.map(([name, value]) => (value === "" ? name : `${name}=${value}`)).join("&")}`;
}

// The parts of a connection string the form shows as separate fields.
export interface ServerFields {
  // mongodb+srv://: the host is a name whose DNS records list the servers, as Atlas gives.
  srv: boolean;
  host: string;
  // Empty for the default, 27017.
  port: string;
  username: string;
  password: string;
  // The database the user is defined in; empty for the default.
  authSource: string;
}

export const EMPTY_SERVER: ServerFields = { srv: false, host: "", port: "", username: "", password: "", authSource: "" };

// "mongodb://u:p@host:27017/shop?authSource=admin" -> its pieces, each still encoded.
function parts(connectionString: string) {
  const srv = connectionString.startsWith("mongodb+srv://");
  if (!srv && !connectionString.startsWith("mongodb://")) return null;

  const rest = connectionString.slice(srv ? 14 : 10);
  const question = rest.indexOf("?");
  const head = question < 0 ? rest : rest.slice(0, question);
  const at = head.lastIndexOf("@");
  const afterAt = head.slice(at + 1);
  const slash = afterAt.indexOf("/");

  return {
    srv,
    userinfo: at < 0 ? null : head.slice(0, at),
    hosts: slash < 0 ? afterAt : afterAt.slice(0, slash),
    // The default database and the options, kept as they are.
    path: slash < 0 ? "" : afterAt.slice(slash),
    query: question < 0 ? "" : rest.slice(question),
  };
}

// The fields of a connection string, or null when it can't be shown as fields: an address
// that isn't mongodb:// or mongodb+srv://, or one listing several servers.
export function readServerFields(connectionString: string): ServerFields | null {
  if (connectionString.trim() === "") return EMPTY_SERVER;

  const pieces = parts(connectionString.trim());
  if (!pieces || pieces.hosts.includes(",")) return null;

  // An IPv6 address is written in brackets, with the port after them.
  const colon = pieces.hosts.lastIndexOf(":");
  const hasPort = colon > pieces.hosts.lastIndexOf("]");
  const userinfo = pieces.userinfo ?? "";
  const separator = userinfo.indexOf(":");
  const { options } = split(pieces.query ? `x${pieces.query}` : "");

  return {
    srv: pieces.srv,
    host: hasPort ? pieces.hosts.slice(0, colon) : pieces.hosts,
    port: hasPort ? pieces.hosts.slice(colon + 1) : "",
    username: decode(separator < 0 ? userinfo : userinfo.slice(0, separator)),
    password: separator < 0 ? "" : decode(userinfo.slice(separator + 1)),
    authSource: decode(options.find(([name]) => name.toLowerCase() === "authsource")?.[1] ?? ""),
  };
}

// The connection string with these fields in place of its own; the default database and the other
// options are kept. `hiddenPassword`, the stand-in for a saved password, is written as it is.
export function writeServerFields(connectionString: string, fields: ServerFields, hiddenPassword?: string | null) {
  const pieces = parts(connectionString.trim()) ?? { path: "", query: "" };
  const { options } = split(pieces.query ? `x${pieces.query}` : "");
  const kept = options.filter(([name]) => name.toLowerCase() !== "authsource");
  if (fields.authSource.trim()) kept.push(["authSource", encodeURIComponent(fields.authSource.trim())]);

  const host = fields.host.trim();
  const port = fields.port.trim();
  const username = fields.username;
  if (!fields.srv && !host && !port && !username && !fields.password && kept.length === 0 && !pieces.path) return "";

  const password =
    fields.password === "" ? "" : fields.password === hiddenPassword ? hiddenPassword : encodeURIComponent(fields.password);
  const userinfo = username || password ? `${encodeURIComponent(username)}${password ? `:${password}` : ""}@` : "";
  const address = `${host}${port && !fields.srv ? `:${port}` : ""}`;
  const query = kept.map(([name, value]) => (value === "" ? name : `${name}=${value}`)).join("&");
  const path = query && !pieces.path ? "/" : pieces.path;

  return `${fields.srv ? "mongodb+srv://" : "mongodb://"}${userinfo}${address}${path}${query ? `?${query}` : ""}`;
}

// A problem with the fields that stops the connection from working, or null.
export function serverFieldsProblem(fields: ServerFields): string | null {
  if (!fields.host.trim()) return "Enter the server's address, e.g. localhost";
  if (/[\s/?#@,]/.test(fields.host.trim())) return "The address is a host name or an IP address only";
  const port = fields.port.trim();
  if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    return "The port is a number from 1 to 65535";
  }
  if (fields.password && !fields.username) return "Enter the user name that goes with the password";
  return null;
}

export const EMPTY_SSH: SshSettings = {
  host: "",
  port: 22,
  username: "",
  method: "password",
  keyPath: null,
  hostKey: null,
};

// What stops the tunnel's settings from being used, or null.
export function sshProblem(ssh: SshSettings, connectionString: string): string | null {
  if (!ssh.host.trim()) return "Enter the address of the SSH server";
  if (!Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535) return "Enter the SSH server's port, usually 22";
  if (!ssh.username.trim()) return "Enter the user name for the SSH server";
  if (ssh.method === "key" && !ssh.keyPath?.trim()) return "Choose the private key file";
  if (connectionString.trim().startsWith("mongodb+srv://")) {
    return "A mongodb+srv:// address can't go through an SSH tunnel: use the mongodb:// address of one server";
  }
  return null;
}

// The servers a connection string lists, for saying which one the tunnel leads to.
export function firstServer(connectionString: string): { server: string; others: number } | null {
  const start = connectionString.indexOf("://");
  if (start < 0) return null;

  const rest = connectionString.slice(start + 3);
  const end = rest.search(/[/?]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const hosts = authority
    .slice(authority.lastIndexOf("@") + 1)
    .split(",")
    .filter(Boolean);

  return hosts.length === 0 ? null : { server: hosts[0], others: hosts.length - 1 };
}

// What stands for the password in a connection string shown masked: always as long, so its length shows nothing.
export const PASSWORD_MASK = "••••••••";

// Where the password is in a connection string, as written (still encoded): between the colon of the
// user name and the @, empty when there is nothing between them. Null when the string names no password.
export function passwordSpan(connectionString: string): { start: number; end: number } | null {
  const lead = connectionString.length - connectionString.trimStart().length;
  const text = connectionString.slice(lead);
  const scheme = text.startsWith("mongodb+srv://") ? 14 : text.startsWith("mongodb://") ? 10 : 0;
  if (scheme === 0) return null;

  const rest = text.slice(scheme);
  const question = rest.indexOf("?");
  const head = question < 0 ? rest : rest.slice(0, question);
  const at = head.lastIndexOf("@");
  const separator = at < 0 ? -1 : head.slice(0, at).indexOf(":");
  if (separator < 0) return null;

  return { start: lead + scheme + separator + 1, end: lead + scheme + at };
}

// The connection string with its password masked, for showing it without giving the password away.
export function maskPassword(connectionString: string): string {
  const span = passwordSpan(connectionString);
  return span && span.end > span.start
    ? `${connectionString.slice(0, span.start)}${PASSWORD_MASK}${connectionString.slice(span.end)}`
    : connectionString;
}

// The connection string after an edit made to it while masked (`shown`), given the string before the edit.
// The mask left whole keeps the password, with what was typed before or after it added; dots removed from
// it remove as many characters from the end. Anything else typed over it is the new password. A password
// not known here (a saved one, whose stand-in is the mask itself) can only be kept whole or replaced.
export function unmaskEdit(before: string, shown: string): string {
  const span = passwordSpan(shown);
  if (!span) return shown;

  const written = shown.slice(span.start, span.end);
  const previousSpan = passwordSpan(before);
  const previous = previousSpan ? before.slice(previousSpan.start, previousSpan.end) : "";
  const known = previous !== PASSWORD_MASK;
  const dots = written.split("•").length - 1;
  const typed = written.split("•").join("");

  let password: string;
  if (written === PASSWORD_MASK) {
    password = previous;
  } else if (written.includes(PASSWORD_MASK) && known) {
    const at = written.indexOf(PASSWORD_MASK);
    password = `${written.slice(0, at)}${previous}${written.slice(at + PASSWORD_MASK.length)}`;
  } else if (typed === "" && dots < PASSWORD_MASK.length && known) {
    password = previous.slice(0, Math.max(previous.length - (PASSWORD_MASK.length - dots), 0));
  } else {
    password = typed;
  }

  return `${shown.slice(0, span.start)}${password}${shown.slice(span.end)}`;
}

// Where the caret goes in `display`, the text shown masked after an edit, for a caret at `typedAt` in
// `shown`, the text as edited. Before the password it stays; in it, it goes after the mask, so that the
// next key goes on with the password; after it, it moves by as much as the mask lengthened or shortened it.
export function maskedCaret(shown: string, display: string, typedAt: number): number {
  const inShown = passwordSpan(shown);
  const inDisplay = passwordSpan(display);
  if (!inShown || !inDisplay || typedAt <= inShown.start) return typedAt;
  if (typedAt <= inShown.end) return inDisplay.end;
  return typedAt + display.length - shown.length;
}
