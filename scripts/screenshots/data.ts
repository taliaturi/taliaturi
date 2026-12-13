// Invented data for the README screenshots: a shipping company, Saltmarsh Freight.
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0").slice(-width);
// Seconds from November 2026, a fixed per-process value and a counter, as real ObjectIds are built.
const oid = (n: number) => ({
  $oid: hex(0x6ae6d800 + n * 47_311 + ((n * 7919) % 3600), 8) + "a41f93c27e" + hex(0x5b1e07 + n * 131 + (n % 7) * 4099, 6),
});
const date = (iso: string) => ({ $date: { $numberLong: String(Date.parse(iso)) } });
const dec = (s: string) => ({ $numberDecimal: s });

const connections = [
  { id: "c1", name: "Saltmarsh Freight · production", environment: "production" },
  { id: "c2", name: "Saltmarsh Freight · staging", environment: "test" },
  { id: "c3", name: "Reporting replica (Frankfurt)", environment: "none" },
  { id: "c4", name: "Local sandbox", environment: "development" },
];

const databases = [
  { name: "freight_ops", sizeOnDisk: 2_412_773_376, empty: false },
  { name: "customer_portal", sizeOnDisk: 687_865_856, empty: false },
  { name: "billing", sizeOnDisk: 1_203_765_248, empty: false },
  { name: "vessel_telemetry", sizeOnDisk: 9_871_237_120, empty: false },
  { name: "admin", sizeOnDisk: 245_760, empty: false },
  { name: "config", sizeOnDisk: 110_592, empty: false },
  { name: "local", sizeOnDisk: 73_728, empty: false },
];

const coll = (name: string, type = "collection") => ({ name, type, options: {} });
const collections: Record<string, unknown[]> = {
  freight_ops: [
    coll("shipments"),
    coll("containers"),
    coll("port_calls"),
    coll("vessels"),
    coll("customs_declarations"),
    coll("carrier_rates"),
    coll("delays_by_port", "view"),
  ],
  customer_portal: [coll("accounts"), coll("sessions"), coll("support_tickets")],
  billing: [coll("invoices"), coll("payments"), coll("credit_notes")],
  vessel_telemetry: [coll("positions", "timeseries"), coll("engine_readings", "timeseries")],
};

const ports = [
  ["GBFXT", "Felixstowe", "GB"],
  ["NLRTM", "Rotterdam", "NL"],
  ["ITGOA", "Genoa", "IT"],
  ["SGSIN", "Singapore", "SG"],
  ["CNSHA", "Shanghai", "CN"],
  ["ESALG", "Algeciras", "ES"],
  ["DEHAM", "Hamburg", "DE"],
  ["USNYC", "New York", "US"],
];
const vessels = ["MV Northern Tern", "MV Calypso Ridge", "MV Lantern Bay", "MV Harrier Strait", "MV Ostra Marina"];
const statuses = ["in_transit", "at_port", "customs_hold", "delivered", "in_transit", "booked", "in_transit", "delivered"];
const shippers = [
  "Brackenridge Ceramics Ltd",
  "Fjordgran Timber AS",
  "Casa Olearia Ferrante",
  "Pemberton & Hale Textiles",
  "Kaito Precision Parts",
  "Ashgrove Coffee Roasters",
  "Valmora Wines S.L.",
  "Thistledown Outdoor Co.",
];

const shipments = Array.from({ length: 50 }, (_, i) => {
  const o = ports[i % ports.length];
  const d = ports[(i * 3 + 2) % ports.length];
  const day = String(1 + (i % 27)).padStart(2, "0");
  const doc: Record<string, unknown> = {
    _id: oid(i),
    reference: `SMF-2026-${String(18420 + i * 7)}`,
    shipper: shippers[i % shippers.length],
    status: statuses[i % statuses.length],
    origin: { port: o[0], city: o[1], country: o[2] },
    destination: { port: d[0], city: d[1], country: d[2] },
    vessel: vessels[i % vessels.length],
    containers: Array.from({ length: 1 + (i % 3) }, (_, k) => ({
      number: `SMFU${String(4810230 + i * 13 + k)}`,
      type: k % 2 ? "40HC" : "20GP",
      sealed: (i + k) % 9 !== 3,
    })),
    weightKg: 8_400 + ((i * 1733) % 19_000),
    declaredValue: dec(`${(12_500 + ((i * 4177) % 88_000)).toLocaleString("en-GB").replace(/,/g, "")}.00`),
    hazardous: i % 11 === 4,
    departedAt: date(`2026-11-${day}T0${i % 10}:30:00.000Z`),
    eta: date(`2026-12-${day}T1${i % 10}:00:00.000Z`),
    tags: i % 4 === 0 ? ["priority", "insured"] : ["insured"],
  };
  if (doc.status === "booked") delete doc.vessel;
  if (i % 3 === 0) doc.notes = ["Reefer plugged in at origin", "Consignee closed on Saturdays", "Fragile: stack max 2 high"][i % 3 ? 1 : (i / 3) % 3];
  if (i % 5 === 2) doc.customsHold = { reason: "Missing certificate of origin", since: date(`2026-12-0${1 + (i % 9)}T09:12:00.000Z`) };
  return doc;
});

const holdReasons = [
  "Missing certificate of origin",
  "Commodity code under review",
  "Physical inspection requested",
  "Declared value queried",
];

const heldShipments = () => shipments.slice(0, 50).map((d, i) => ({
  ...d,
  _id: oid(400 + i),
  reference: `SMF-2026-${17305 + i * 11}`,
  status: "customs_hold",
  weightKg: 10_250 + ((i * 2741) % 16_000),
  customsHold: {
    reason: holdReasons[i % holdReasons.length],
    office: ["Felixstowe", "Rotterdam", "Genoa", "Hamburg"][i % 4],
    since: date(`2026-12-${String(1 + (i % 12)).padStart(2, "0")}T09:${String(10 + i).slice(-2)}:00.000Z`),
  },
}));

const officeTotals = [
  { _id: "Felixstowe", holds: 412, declaredValue: dec("9184520.00"), avgWeightKg: 17_842.6, oldestSince: date("2026-11-19T08:41:00.000Z") },
  { _id: "Rotterdam", holds: 367, declaredValue: dec("8021375.50"), avgWeightKg: 16_310.2, oldestSince: date("2026-11-22T13:05:00.000Z") },
  { _id: "Hamburg", holds: 298, declaredValue: dec("6655010.00"), avgWeightKg: 18_904.9, oldestSince: date("2026-11-25T06:17:00.000Z") },
  { _id: "Genoa", holds: 207, declaredValue: dec("4410238.75"), avgWeightKg: 15_276.4, oldestSince: date("2026-11-27T10:52:00.000Z") },
];

const savedStages = [
  { operator: "$match", body: '{ status: "customs_hold", weightKg: { $gt: 10000 } }', enabled: true },
  {
    operator: "$group",
    body: `{
  _id: "$customsHold.office",
  holds: { $sum: 1 },
  declaredValue: { $sum: "$declaredValue" },
  avgWeightKg: { $avg: "$weightKg" },
  oldestSince: { $min: "$customsHold.since" }
}`,
    enabled: true,
  },
  { operator: "$sort", body: "{ holds: -1 }", enabled: true },
];

const indexes = [
  { name: "_id_", key: { _id: 1 }, unique: false },
  { name: "reference_1", key: { reference: 1 }, unique: true },
  { name: "status_1_eta_1", key: { status: 1, eta: 1 }, unique: false },
  { name: "destination.port_1", key: { "destination.port": 1 }, unique: false },
];

// The schema of a 1,000-document sample, worked out from the shipments above.
function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  const o = v as Record<string, unknown>;
  if ("$oid" in o) return "objectId";
  if ("$date" in o) return "date";
  if ("$numberDecimal" in o) return "decimal";
  return "object";
}

function analyzeSchema() {
  const docs = [...shipments, ...heldShipments().slice(0, 12)];
  const scale = 1000 / docs.length;
  type Acc = { path: string; depth: number; docs: Set<number>; types: Map<string, number>; el: Map<string, number>; lens: number[]; nums: number[]; dates: string[]; examples: unknown[] };
  const fields = new Map<string, Acc>();
  const visit = (value: unknown, path: string, depth: number, doc: number) => {
    let f = fields.get(path);
    if (!f) fields.set(path, (f = { path, depth, docs: new Set(), types: new Map(), el: new Map(), lens: [], nums: [], dates: [], examples: [] }));
    f.docs.add(doc);
    const t = typeOf(value);
    f.types.set(t, (f.types.get(t) ?? 0) + 1);
    if (t === "int" || t === "double") f.nums.push(value as number);
    if (t === "date") f.nums.push(Number((value as { $date: { $numberLong: string } }).$date.$numberLong));
    if (t !== "object" && t !== "array" && f.examples.length < 3 && !f.examples.some((e) => JSON.stringify(e) === JSON.stringify(value)))
      f.examples.push(value);
    if (t === "object") for (const [k, v] of Object.entries(value as object)) visit(v, `${path}.${k}`, depth + 1, doc);
    if (t === "array") {
      const arr = value as unknown[];
      f.lens.push(arr.length);
      for (const e of arr) {
        const et = typeOf(e);
        f.el.set(et, (f.el.get(et) ?? 0) + 1);
        if (et === "object") for (const [k, v] of Object.entries(e as object)) visit(v, `${path}.${k}`, depth + 1, doc);
        else if (f.examples.length < 3 && !f.examples.includes(e)) f.examples.push(e);
      }
    }
  };
  docs.forEach((d, i) => Object.entries(d).forEach(([k, v]) => visit(v, k, 0, i)));
  const n = (x: number) => Math.round(x * scale);
  const byCount = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([t, c]) => [t, n(c)] as [string, number]);
  return {
    documents: 1000,
    sampled: true,
    truncated: false,
    fields: [...fields.values()].map((f) => ({
      path: f.path,
      depth: f.depth,
      documents: n(f.docs.size),
      types: byCount(f.types),
      elementTypes: byCount(f.el),
      shortest: f.lens.length ? Math.min(...f.lens) : null,
      longest: f.lens.length ? Math.max(...f.lens) : null,
      averageLength: f.lens.length ? f.lens.reduce((a, b) => a + b, 0) / f.lens.length : null,
      min: !f.nums.length ? null : f.types.has("date") ? { $date: { $numberLong: String(Math.min(...f.nums)) } } : Math.min(...f.nums),
      max: !f.nums.length ? null : f.types.has("date") ? { $date: { $numberLong: String(Math.max(...f.nums)) } } : Math.max(...f.nums),
      examples: f.examples,
    })),
  };
}

export function handle(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "list_connections":
      return connections;
    case "connect":
    case "disconnect":
      return null;
    case "get_databases":
      return databases;
    case "get_collections":
      return collections[args.databaseName as string] ?? [];
    case "find_documents": {
      const skip = (args.skip as number) ?? 0;
      const limit = (args.limit as number) || 50;
      const filter = String(args.filter ?? "");
      if (filter.includes("customs_hold")) {
        const held = heldShipments();
        return { documents: held.slice(skip, skip + limit), total: 1_284 };
      }
      return { documents: shipments.slice(skip, skip + limit), total: 184_327 };
    }
    case "list_indexes":
      return indexes;
    case "list_backup_plans":
    case "list_query_history":
    case "list_collection_filters":
    case "list_changes":
    case "list_search_indexes":
      return [];
    // Nothing to show: no saved filters, no plan badge, no update.
    case "get_collection_filters":
    case "set_collection_filters":
    case "record_query":
    case "explain_filter":
    case "plugin:updater|check":
      return null;
    case "get_saved_pipelines":
      return { saved: [{ id: "p1", name: "Customs holds by office", stages: savedStages }] };
    case "sample_documents":
      return shipments;
    case "aggregate_preview": {
      const pipeline = JSON.parse(String(args.pipeline)) as Record<string, unknown>[];
      const last = Object.keys(pipeline[pipeline.length - 1] ?? {})[0];
      if (last === "$group" || last === "$sort") {
        // $group hands its groups out in no particular order; $sort puts the busiest office first.
        const rows = last === "$sort" ? officeTotals : [...officeTotals].reverse();
        return { documents: rows, more: false, millis: last === "$sort" ? 41 : 38, writtenTo: null };
      }
      if (pipeline.some((st) => JSON.stringify(st).includes("customs_hold")))
        return { documents: heldShipments().slice(0, 20), more: true, millis: 12, writtenTo: null };
      return { documents: shipments.slice(0, 20), more: true, millis: 14, writtenTo: null };
    }
    case "analyze_schema":
      return analyzeSchema();
    case "server_info":
      return {
        c1: { version: "8.0.4", topology: "Replica set sm-prod-eu" },
        c2: { version: "8.0.4", topology: "Replica set sm-staging" },
        c3: { version: "7.0.14", topology: "Sharded cluster" },
        c4: { version: "8.2.1", topology: "Standalone" },
      }[args.connectionId as string];
    case "plugin:app|version":
      return "0.2.0";
  }
  return undefined;
}
