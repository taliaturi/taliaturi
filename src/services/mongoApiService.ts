import { Channel, invoke } from "@tauri-apps/api/core";

// Values a write or an index ran into because a unique index allows them only once.
export interface Duplicate {
  index: string;
  // The fields of the index and the values in question, as canonical Extended JSON.
  values: { [field: string]: EJson };
  // The _id of the document already holding them, when one write collided with it.
  holder: EJson | null;
  // How many documents share them, when an index could not be built.
  count: number | null;
}

// A command's failure. Most carry only their message; some say more about what went wrong.
export class ServerError extends Error {
  duplicate: Duplicate | null;

  constructor(message: string, duplicate: Duplicate | null = null) {
    super(message);
    this.name = "ServerError";
    this.duplicate = duplicate;
  }
}

// Failures with details travel as JSON: { "message": ..., "duplicate": ... }.
export function readFailure(text: string): ServerError {
  if (text.startsWith("{")) {
    try {
      const failure = JSON.parse(text) as { message?: unknown; duplicate?: Duplicate };
      if (typeof failure.message === "string") return new ServerError(failure.message, failure.duplicate ?? null);
    } catch {
      // Not one of ours: the text is the message.
    }
  }

  return new ServerError(text);
}

// What a connection is for. Production connections open with their writes locked.
export type Environment = "none" | "development" | "test" | "production";

export interface ConnectionSummary {
  id: string;
  name: string;
  environment: Environment;
}

// Stands in for a saved password or passphrase that the backend keeps to itself.
export const HIDDEN_SECRET = "••••••••";

// How to reach the SSH server a connection goes through.
export interface SshSettings {
  host: string;
  port: number;
  username: string;
  method: "password" | "key";
  keyPath?: string | null;
  // The SSH server's key as a SHA-256 fingerprint, recorded the first time it was reached.
  hostKey?: string | null;
}

export interface StoredConnection {
  id: string;
  name: string;
  connectionString: string;
  environment: Environment;
  // With the SSH password or key passphrase: HIDDEN_SECRET keeps the saved one, empty removes it.
  ssh?: (SshSettings & { secret: string | null }) | null;
}

// A saved connection as shown in the edit dialog.
export interface EditableConnection extends Omit<StoredConnection, "ssh"> {
  // The placeholder standing in for the saved password inside `connectionString`, when it has one.
  hiddenPassword: string | null;
  ssh: SshSettings | null;
  // True when a password or key passphrase is saved for the SSH server.
  sshSecretSaved: boolean;
}

export interface DatabaseInfo {
  name: string;
  // Rust sends missing values as null.
  sizeOnDisk: number | null;
  empty: boolean | null;
}

export interface CollectionInfo {
  name: string;
  type: string;
  options: Record<string, unknown> | null;
}

export type EJson = null | boolean | number | string | EJson[] | { [key: string]: EJson };

export interface DocumentQuery {
  filter: string;
  sort: string;
  skip: number;
  limit: number;
}

export interface FieldUpdate {
  // The document's _id, as Extended JSON.
  id: EJson;
  // Dotted path including array indexes, e.g. "items.0.qty".
  path: string;
  // The value shown to the user; the update is refused if it changed in the meantime.
  expected: EJson;
  value: EJson;
}

export type ChangeKind =
  | "setValue"
  | "removeField"
  | "addField"
  | "renameField"
  | "replaceDocument"
  | "insertDocument"
  | "deleteDocument"
  | "bulkChange";

export type ConvertTarget = "string" | "int" | "long" | "double" | "decimal" | "bool" | "date" | "objectId";

// One change to every document a filter matches. `value` is Extended JSON text.
export type BulkAction =
  // Unless `addMissing`, documents without the field are left alone.
  | { kind: "setValue"; path: string; value: string; addMissing: boolean }
  | { kind: "removeField"; path: string }
  | { kind: "renameField"; path: string; to: string }
  | { kind: "convertType"; path: string; to: ConvertTarget };

export interface BulkPreview {
  matched: number;
  // The first documents in _id order: the fields the change touches, before and after it.
  samples: { before: { [key: string]: EJson }; after: { [key: string]: EJson } }[];
  // For a conversion: values that can't be converted and will stay as they are.
  notConverted: number | null;
  // For a Set: documents of the filter without the field, which get it or are left alone.
  missing: number | null;
  undoable: boolean;
}

// The fields of a database's collections that hold one document's _id.
export interface Referrers {
  referrers: { collection: string; field: string; count: number }[];
  // Collections looked at, and whether the search stopped before the last ones.
  collections: number;
  stoppedEarly: boolean;
}

export interface BulkResult {
  matched: number;
  modified: number;
  undoable: boolean;
}

// A change made to a document from the application, as kept in its history.
export interface Change {
  id: string;
  // Milliseconds since the epoch.
  at: number;
  connectionId: string;
  database: string;
  collection: string;
  documentId: EJson;
  kind: ChangeKind;
  // The field changed, for changes to a single field.
  path: string | null;
  // Where a renamed field went.
  to?: string | null;
  // The field or the document before and after; null when there was none.
  before: EJson | null;
  after: EJson | null;
  undoneAt: number | null;
  // What an undo could not do, when it could not do all of it.
  note?: string | null;
}

export type IndexKind = "asc" | "desc" | "text" | "2dsphere" | "hashed";

export interface IndexKey {
  field: string;
  // One of IndexKind for the indexes this app creates; the server can report others.
  kind: string;
}

export interface IndexInfo {
  name: string;
  keys: IndexKey[];
  unique: boolean;
  sparse: boolean;
  hidden: boolean;
  ttlSeconds: number | null;
  partialFilter: EJson | null;
  // Best effort: null when the server doesn't report them.
  sizeBytes: number | null;
  usageCount: number | null;
  usageSince: string | null;
}

export interface NewIndex {
  keys: IndexKey[];
  // Left out to get MongoDB's default name.
  name: string | null;
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
  // Extended JSON text.
  partialFilter: string | null;
}

export interface ExportRequest {
  collections: string[];
  // Where to write the ZIP archive.
  path: string;
  // Indented JSON arrays instead of one document per line.
  pretty: boolean;
  // Chosen by the caller, to be able to cancel this export.
  exportId: string;
}

export interface ExportProgress {
  collection: string;
  // Position of that collection among the ones being exported, from 0.
  collectionIndex: number;
  collectionCount: number;
  // Documents written so far, across all collections.
  documents: number;
}

export interface ExportSummary {
  collections: number;
  documents: number;
  // True when the export was stopped on request; no file is left in that case.
  cancelled: boolean;
}

// A role granted on a database, which is not necessarily the one the user belongs to.
export interface RoleRef {
  role: string;
  db: string;
}

export interface UserInfo {
  name: string;
  roles: RoleRef[];
  // True for the user this connection is authenticated as.
  isCurrent: boolean;
}

export interface UsersOverview {
  users: UserInfo[];
  // Names of the roles that can be granted on the database.
  availableRoles: string[];
}

export interface Privilege {
  // As MongoDB writes it: { db, collection } with "" for every collection, or { cluster: true }…
  resource: { [key: string]: EJson };
  actions: string[];
}

export interface CustomRole {
  name: string;
  privileges: Privilege[];
  // Roles it inherits, with all they allow.
  roles: RoleRef[];
  // Users of this database holding it.
  users: string[];
}

export interface ServerOperation {
  // What killOp takes to stop it: a number, or "shard:number" through a mongos.
  opid: EJson;
  // "query", "insert", "update", "remove", "getmore", "command"…
  op: string;
  ns: string;
  // The command it runs, as JSON text, cut when long.
  command: string | null;
  commandName: string | null;
  seconds: number;
  // How it reads, e.g. "COLLSCAN" or "IXSCAN { status: 1 }".
  planSummary: string | null;
  client: string | null;
  appName: string | null;
  user: string | null;
  // The server's own name for the thread, e.g. "conn42" or "TTLMonitor".
  description: string | null;
  progress: { done: number; total: number } | null;
  message: string | null;
  waitingForLock: boolean;
  killPending: boolean;
  // Run by the server itself rather than by a client.
  internal: boolean;
}

export interface DiagramRelation {
  from: string;
  // The field holding the reference, or "viewOn" and "$lookup" for views.
  field: string;
  to: string;
  kind: "reference" | "view" | "lookup";
  matched: number;
  tried: number;
  // The field holds a list of references.
  many: boolean;
}

export interface Diagram {
  collections: {
    name: string;
    kind: "collection" | "view";
    documents: number | null;
    fields: { name: string; kind: string }[];
    moreFields: number;
  }[];
  relations: DiagramRelation[];
  partial: boolean;
}

export interface SearchIndex {
  name: string;
  // "search" or "vectorSearch"
  kind: string;
  status: string | null;
  queryable: boolean;
  definition: EJson;
  message: string | null;
}

export interface SearchIndexes {
  // False when the server has no search; `reason` then says why.
  available: boolean;
  reason: string | null;
  indexes: SearchIndex[];
}

export interface StoredFile {
  // Canonical Extended JSON, usually an ObjectId.
  id: EJson;
  filename: string | null;
  length: number;
  chunkSize: number;
  uploaded: number | null;
  // Relaxed Extended JSON text.
  metadata: string | null;
}

export interface FilePage {
  files: StoredFile[];
  total: number;
}

export interface Validation {
  // Canonical Extended JSON; null when the collection has none.
  validator: EJson | null;
  level: string;
  action: string;
}

export interface ValidationCheck {
  // Documents in the collection that the rules would refuse, out of all of them.
  failing: number;
  total: number;
  // The _id of a few of them.
  examples: EJson[];
}

export interface ProfilerSettings {
  // 0 off, 1 the operations slower than slowms, 2 every operation.
  level: number;
  slowms: number;
  sampleRate: number;
}

export interface ProfiledOperation {
  at: number;
  op: string;
  ns: string;
  commandName: string | null;
  millis: number;
  planSummary: string | null;
  docsExamined: number | null;
  keysExamined: number | null;
  returned: number | null;
  // Canonical Extended JSON, when the operation had them.
  filter: EJson | null;
  sort: EJson | null;
  pipeline: EJson | null;
  // The whole command, relaxed Extended JSON, cut when long.
  command: string | null;
  appName: string | null;
  client: string | null;
  user: string | null;
}

export interface ServerMetrics {
  // When the server took them, in milliseconds since the epoch.
  at: number;
  // Seconds since the server started.
  uptime: number;
  // Counted since the server started.
  opcounters: { insert: number; query: number; update: number; delete: number; getmore: number; command: number };
  connections: number;
  availableConnections: number | null;
  // Megabytes.
  residentMemory: number | null;
  virtualMemory: number | null;
  // Bytes since the server started.
  bytesIn: number;
  bytesOut: number;
  // Time spent on each collection since the server started, from top; null where top can't run.
  namespaces: { ns: string; readMicros: number; writeMicros: number; count: number }[] | null;
}

export interface FieldSchema {
  path: string;
  // 0 for a top-level field.
  depth: number;
  // Documents that have it.
  documents: number;
  // [type as $type names it, values of that type], most frequent first; inside arrays each element counts.
  types: [string, number][];
  // For arrays: the types of their elements, and how many elements they have.
  elementTypes: [string, number][];
  shortest: number | null;
  longest: number | null;
  averageLength: number | null;
  // Smallest and largest number or date.
  min: EJson | null;
  max: EJson | null;
  examples: EJson[];
}

// How a field's values spread in a random sample of the documents of a filter, for a column's header.
export interface ColumnProfile {
  path: string;
  // Documents sampled, and those having the field (null included).
  documents: number;
  present: number;
  // [type as $type names it, values], most frequent first.
  types: [string, number][];
  // For numbers and dates with many values: counts in equal bands from min to max (dates in milliseconds).
  histogram: { kind: "number" | "date"; min: number; max: number; counts: number[] } | null;
  top: { value: EJson; count: number }[];
  distinct: number;
}

export interface CollectionSchema {
  documents: number;
  // True when the documents are a random sample rather than all of them.
  sampled: boolean;
  fields: FieldSchema[];
  truncated: boolean;
}

// What a statement of the shell would do, worked out without doing it.
export interface WritePreview {
  action: "update" | "replace" | "delete" | "insert" | "drop" | "dropDatabase";
  // Documents it would touch (collections, for a database dropped).
  count: number;
  // Documents of the collection.
  total: number;
  // Nothing matches and it would insert a document instead.
  upsert: boolean;
  // Some of them as they are and as they would be; null before an insert, after a delete or when not known.
  samples: { before: EJson | null; after: EJson | null }[];
  // Why what they would become isn't shown.
  unknownAfter: string | null;
}

export interface ShellResult {
  // Documents a read returned.
  documents: { [key: string]: EJson }[] | null;
  // True when there are more documents than those returned.
  more: boolean;
  // A single value: a count, a document, a list of names, a command's reply.
  value: EJson | null;
  // What a write did, in words.
  message: string | null;
  millis: number;
}

export interface AggregateResult {
  documents: { [key: string]: EJson }[];
  // True when there are more results than those returned.
  more: boolean;
  millis: number;
  // The collection a pipeline ending in $out or $merge wrote to.
  writtenTo: string | null;
}

export type DocumentExportFormat = "jsonl" | "json" | "csv";

export interface DocumentExportRequest {
  // The query whose results are exported, as Extended JSON text; empty for no filter or no sort.
  filter: string;
  sort: string;
  format: DocumentExportFormat;
  // Where to write the file.
  path: string;
  // Chosen by the caller, to be able to cancel this export.
  operationId: string;
}

export interface DocumentExportSummary {
  documents: number;
  // True when the export was stopped on request; no file is left in that case.
  cancelled: boolean;
}

export interface ArchiveInfo {
  // The database the archive was exported from, when it says so.
  database: string | null;
  collections: {
    collection: string;
    // Known only for archives written by this app.
    documents: number | null;
    // Indexes the archive holds for it, created after its documents.
    indexes: number;
  }[];
  // Views the archive defines, with the collection or view each reads from.
  views: { name: string; viewOn: string }[];
}

export interface ImportRequest {
  // The ZIP archive to read.
  path: string;
  targetName: string;
  collections: string[];
  // Delete collections that already exist and load them again, instead of skipping them.
  replaceExisting: boolean;
  // Views of the archive to create where their name is free.
  views: string[];
  // Chosen by the caller, to be able to cancel this import.
  operationId: string;
}

export interface ImportProgress {
  collection: string;
  // Position of that collection among the ones being imported, from 0.
  collectionIndex: number;
  collectionCount: number;
  // Documents imported so far, across all collections.
  documents: number;
}

export interface ImportSummary {
  // Collections fully imported.
  collections: number;
  documents: number;
  // Collections left untouched because they already existed.
  skipped: string[];
  indexes: number;
  // Indexes the server refused, each with the reason.
  indexFailures: string[];
  views: string[];
  viewFailures: string[];
  // True when the import was stopped on request. Collections imported before that are kept.
  cancelled: boolean;
}

export interface CloneProgress {
  // "copying" while documents are copied, "indexing" while the collection's indexes are built,
  // "verifying" while a rename checks the copy against the original.
  phase: "copying" | "indexing" | "verifying";
  collection: string;
  // Position of that collection among the ones being cloned, from 0.
  collectionIndex: number;
  collectionCount: number;
  // Documents copied so far, across all collections.
  documents: number;
}

export interface CloneSummary {
  collections: number;
  documents: number;
  indexes: number;
  // True when the clone was stopped on request; the partial copy is removed in that case.
  cancelled: boolean;
}

// What a copy does with a document whose _id is already in the target collection.
export type OnConflict = "skip" | "replace";

export interface CopyRequest {
  // Extended JSON; null copies the whole collection.
  filter: string | null;
  targetConnectionId: string;
  targetDatabase: string;
  targetCollection: string;
  onConflict: OnConflict;
  copyIndexes: boolean;
}

export interface CopyProgress {
  // Documents handled so far, whatever happened to them.
  done: number;
  total: number;
}

export interface CopySummary {
  inserted: number;
  replaced: number;
  // Left out because their _id, or a value of a unique index, was already there.
  skipped: number;
  // Refused by the target for another reason, such as its validation rules; the first reason is kept.
  failed: number;
  firstFailure: string | null;
  // The target collection didn't exist and was created with the source's options.
  created: boolean;
  indexes: number;
  indexFailure: string | null;
  cancelled: boolean;
}

// Sizes are in bytes. A figure the server doesn't report is null.
export interface CollectionStats {
  documents: number | null;
  dataSize: number | null;
  storageSize: number | null;
  averageDocumentSize: number | null;
  indexCount: number | null;
  indexSize: number | null;
  capped: boolean;
  // Limits of a capped collection.
  maxSize: number | null;
  maxDocuments: number | null;
}

export interface DatabaseStats {
  collections: number | null;
  views: number | null;
  documents: number | null;
  dataSize: number | null;
  storageSize: number | null;
  indexCount: number | null;
  indexSize: number | null;
  // Storage and indexes together.
  totalSize: number | null;
  // Largest first. `stats` is null for views and for collections whose statistics could not be read.
  breakdown: { name: string; kind: string; stats: CollectionStats | null }[];
}

export interface NewCollection {
  name: string;
  // Set to make the collection capped: a fixed amount of data, the oldest documents discarded first.
  capped: { sizeBytes: number; maxDocuments: number | null } | null;
}

export interface RenameSummary extends CloneSummary {
  // Users and user-defined roles recreated under the new name.
  users: string[];
  roles: string[];
  // Users left under the old name because the connection is authenticated as them.
  keptUsers: string[];
  // What could not be tidied up after the rename succeeded.
  warnings: string[];
}

export interface RenameRequest {
  targetName: string;
  // Recreate the database's users and user-defined roles under the new name.
  moveUsers: boolean;
  // A new password for each user to move: the existing ones can't be read back from the server.
  users: { name: string; password: string }[];
  // Chosen by the caller, to be able to cancel while the database is being copied.
  operationId: string;
}

export interface FieldValues {
  // Most frequent first; each value in canonical Extended JSON, with the documents holding it.
  values: { value: EJson; count: number }[];
  // Set when only this many matching documents were counted, because all of them took too long.
  scanned: number | null;
}

export interface TypeCount {
  // As $type names it: "string", "int", "date", "null", "missing", ...
  typeName: string;
  // Documents where the field has this type.
  count: number;
  // The smallest and largest value of this type.
  min: EJson;
  max: EJson;
}

export interface FieldDistribution {
  // Documents counted: those matching the filter, or the part of them that was scanned.
  total: number;
  // Most frequent first, "missing" included.
  types: TypeCount[];
  // Most frequent first; the elements of an array count one by one, once per document.
  values: { value: EJson; count: number }[];
  // How many different values there are in all.
  distinct: number;
  // Set when only this many matching documents were counted, because all of them took too long.
  scanned: number | null;
}

export interface FieldQuality {
  field: string;
  // Documents per type, as $type names it, "missing" included; most frequent first.
  types: { typeName: string; count: number }[];
  // Documents where the field is an empty string, array or object.
  empty: number;
}

export interface QualityReport {
  // Documents looked at.
  total: number;
  fields: FieldQuality[];
  // Set when only this many matching documents were looked at, because all of them took too long.
  scanned: number | null;
}

export interface Duplicates {
  // Most documents first: the shared values by field (null standing for missing too), and the first few _ids.
  groups: { values: { [field: string]: EJson }; count: number; ids: EJson[] }[];
  // All the sets of values shared by more than one document, and the documents involved.
  groupCount: number;
  documentCount: number;
  scanned: number | null;
}

export interface QueryPlan {
  // The stages of the plan the server chose, each once.
  stages: string[];
  // Key patterns in canonical Extended JSON; null when the server gives them only as text.
  indexes: { name: string; keys: EJson }[];
  // Reads every document of the collection.
  collectionScan: boolean;
  // Sorts the documents itself, rather than reading them in order from an index.
  inMemorySort: boolean;
  // Goes straight to one document by its _id.
  byId: boolean;
  // Present when the query was run to measure it.
  measured: { returned: number; keysExamined: number; documentsExamined: number; millis: number } | null;
}

export type BackupSchedule =
  | { every: "hours"; hours: number }
  // A local time, "HH:MM".
  | { every: "day"; at: string }
  // 0 for Monday to 6 for Sunday.
  | { every: "week"; day: number; at: string };

export interface BackupRun {
  // Milliseconds since the Unix epoch.
  at: number;
  ok: boolean;
  file: string | null;
  message: string | null;
  collections: number;
  documents: number;
  // Older archives deleted to keep only the most recent ones.
  removed: string[];
}

export interface BackupPlan {
  id: string;
  connectionId: string;
  database: string;
  folder: string;
  schedule: BackupSchedule;
  // How many archives of the database to keep in the folder.
  keep: number;
  enabled: boolean;
  createdAt?: number;
  last?: BackupRun | null;
}

export interface BackupPlanStatus extends BackupPlan {
  // Milliseconds since the Unix epoch; null while the plan is turned off.
  nextRun: number | null;
  running: boolean;
}

export interface BackupFile {
  path: string;
  name: string;
  size: number;
  modified: number;
}

export type IndexStatus = "same" | "renamed" | "missing" | "extra" | "different";

export interface CollectionDiff {
  name: string;
  presence: "both" | "sourceOnly" | "targetOnly";
  // "collection" or "view", on each side where it exists.
  sourceType: string | null;
  targetType: string | null;
  // Options set differently, each value null where that side doesn't set it.
  options: { key: string; source: EJson; target: EJson; changeable: boolean }[];
  // Index specifications as createIndexes takes them; targetName is set for a renamed index.
  indexes: { name: string; status: IndexStatus; source: EJson; target: EJson; targetName: string | null }[];
}

export type SchemaChange =
  | { kind: "createCollection"; collection: string }
  | { kind: "createIndex"; collection: string; index: string }
  | { kind: "replaceIndex"; collection: string; index: string }
  | { kind: "dropIndex"; collection: string; index: string }
  | { kind: "updateOptions"; collection: string; keys: string[] };

export interface DatabaseRef {
  connectionId: string;
  database: string;
}

export interface SyncActions {
  // Copy the documents the target lacks.
  insert: boolean;
  // Overwrite the target's documents that differ with the source's.
  update: boolean;
  // Delete the target's documents the source doesn't have.
  delete: boolean;
}

export interface SyncRequest {
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceCollection: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetCollection: string;
  // Extended JSON applied to both sides; empty compares the whole collections.
  filter: string;
  // Fields pairing the documents of the two sides; _id when empty.
  key: string[];
  // Fields left out of the comparison.
  ignore: string[];
  // What to change in the target; null only compares.
  apply: SyncActions | null;
}

export interface SyncProgress {
  phase: "target" | "source" | "delete";
  done: number;
  total: number;
}

export interface SyncSample {
  // The key's values by field.
  key: { [field: string]: EJson };
  sourceId: EJson | null;
  targetId: EJson | null;
}

export interface SyncReport {
  sourceCount: number;
  targetCount: number;
  identical: number;
  sourceOnly: number;
  targetOnly: number;
  different: number;
  // Documents that can't be paired: their key is repeated on their side, or goes through an array.
  sourceAmbiguous: number;
  targetAmbiguous: number;
  sourceOnlySamples: SyncSample[];
  targetOnlySamples: SyncSample[];
  differentSamples: SyncSample[];
  applied: boolean;
  inserted: number;
  updated: number;
  deleted: number;
  failed: number;
  firstFailure: string | null;
  cancelled: boolean;
}

export type FileFormat = "json" | "csv";

export type FieldKind = "keep" | "auto" | "string" | "number" | "boolean" | "date" | "objectId";

export interface FieldMapping {
  // The field or column in the file.
  source: string;
  // Where it goes in the document; a dotted name makes nested documents.
  target: string;
  include: boolean;
  kind: FieldKind;
}

export interface FileInfo {
  format: FileFormat;
  delimiter: string;
  // Fields found in the first records, with a few values each and, for JSON, their types.
  fields: { name: string; samples: EJson[]; types: string[]; count: number }[];
  records: number;
  size: number;
}

export type ImportMode = "insert" | "merge" | "replace" | "update";

export interface DocumentsImport {
  path: string;
  format: FileFormat;
  delimiter: string;
  mapping: FieldMapping[];
  mode: ImportMode;
  // Fields matching a record with a document; _id when empty.
  key: string[];
}

export interface DocumentsImportProgress {
  records: number;
  bytes: number;
  size: number;
}

export interface DocumentsImportSummary {
  records: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  firstFailure: string | null;
  cancelled: boolean;
}

export interface DocumentPage {
  // Documents in canonical Extended JSON.
  documents: { [key: string]: EJson }[];
  total: number | null;
}

class MongoApiService {
  private async command<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
      return await invoke<T>(command, args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw readFailure(message || `Tauri command failed: ${command}`);
    }
  }

  async listConnections(): Promise<ConnectionSummary[]> {
    return this.command<ConnectionSummary[]>("list_connections");
  }

  // The password is replaced by a placeholder; saving or testing with it untouched keeps the saved one.
  async getConnection(connectionId: string): Promise<EditableConnection | null> {
    return this.command<EditableConnection | null>("get_connection", { connectionId });
  }

  // Returns `connectionString` with the saved password in place of the placeholder.
  async revealConnectionString(connectionId: string, connectionString: string): Promise<string> {
    return this.command<string>("reveal_connection_string", { connectionId, connectionString });
  }

  async upsertConnection(connection: StoredConnection): Promise<void> {
    await this.command("upsert_connection", { connection });
  }

  // Lets a production connection write, or locks it again.
  async setWritesUnlocked(connectionId: string, unlocked: boolean): Promise<void> {
    await this.command("set_writes_unlocked", { connectionId, unlocked });
  }

  async deleteConnection(connectionId: string): Promise<void> {
    await this.command("delete_connection", { connectionId });
  }

  // Pass the id of the connection being edited so a still-hidden password can be filled in.
  // Resolves to the SSH server's key when the test went through a tunnel.
  async testConnection(
    connectionString: string,
    connectionId: string | null,
    ssh: StoredConnection["ssh"] = null,
  ): Promise<{ sshHostKey: string | null }> {
    return this.command("test_connection", { connectionString, connectionId, ssh });
  }

  async connect(connectionId: string): Promise<void> {
    await this.command("connect", { connectionId });
  }

  async disconnect(connectionId: string): Promise<void> {
    await this.command("disconnect", { connectionId });
  }

  async getDatabases(connectionId: string): Promise<DatabaseInfo[]> {
    return this.command<DatabaseInfo[]>("get_databases", { connectionId });
  }

  async getCollections(connectionId: string, databaseName: string): Promise<CollectionInfo[]> {
    return this.command<CollectionInfo[]>("get_collections", { connectionId, databaseName });
  }

  async findDocuments(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    query: DocumentQuery,
  ): Promise<DocumentPage> {
    return this.command<DocumentPage>("find_documents", { connectionId, databaseName, collectionName, ...query });
  }

  // The most frequent values of a field among the documents matching `filter`.
  async fieldValues(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    field: string,
    limit: number,
  ): Promise<FieldValues> {
    return this.command("field_values", { connectionId, databaseName, collectionName, filter, field, limit });
  }

  // How a field is spread over the documents matching `filter`: types, absences and most frequent values.
  async fieldDistribution(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    field: string,
  ): Promise<FieldDistribution> {
    return this.command("field_distribution", { connectionId, databaseName, collectionName, filter, field });
  }

  // How the server runs a filter and sort. With `measure`, the query is run to count what it reads.
  async explainFilter(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    sort: string,
    limit: number,
    measure: boolean,
  ): Promise<QueryPlan> {
    return this.command("explain_filter", {
      connectionId,
      databaseName,
      collectionName,
      filter,
      sort,
      limit,
      measure,
    });
  }

  // For each field, among the documents matching `filter`: its types, where it is missing, null or empty.
  async fieldQuality(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    fields: string[],
  ): Promise<QualityReport> {
    return this.command("field_quality", { connectionId, databaseName, collectionName, filter, fields });
  }

  // Values shared by several documents, compared as a unique index on `fields` would compare them.
  async findDuplicates(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    fields: string[],
    sparse: boolean,
    limit: number,
  ): Promise<Duplicates> {
    return this.command("find_duplicates", {
      connectionId,
      databaseName,
      collectionName,
      filter,
      fields,
      sparse,
      limit,
    });
  }

  // Documents picked at random, for learning which fields a collection has.
  async sampleDocuments(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    size: number,
  ): Promise<{ [key: string]: EJson }[]> {
    return this.command("sample_documents", { connectionId, databaseName, collectionName, size });
  }

  // Removes one field, provided it still holds `expected`. Returns the document afterwards.
  async removeField(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    removal: Omit<FieldUpdate, "value">,
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("remove_field", {
      connectionId,
      databaseName,
      collectionName,
      id: JSON.stringify(removal.id),
      path: removal.path,
      expected: JSON.stringify(removal.expected),
      changeId,
    });
  }

  // Adds a field that the document doesn't have yet. Returns the document afterwards.
  async addField(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    addition: Omit<FieldUpdate, "expected">,
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("add_field", {
      connectionId,
      databaseName,
      collectionName,
      id: JSON.stringify(addition.id),
      path: addition.path,
      value: JSON.stringify(addition.value),
      changeId,
    });
  }

  // Gives a field another name, in the same object and at the same place. Refused when the value
  // changed since it was read or the new name is taken. Returns the document afterwards.
  async renameField(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    rename: { id: EJson; path: string; name: string; expected: EJson },
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("rename_field", {
      connectionId,
      databaseName,
      collectionName,
      id: JSON.stringify(rename.id),
      path: rename.path,
      name: rename.name,
      expected: JSON.stringify(rename.expected),
      changeId,
    });
  }

  // Saves the changes made to a document in one go: the fields that differ between `expected` (as it was
  // read) and `edited`, each only while it still holds what was read. Returns the document afterwards.
  async updateDocument(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    expected: { [key: string]: EJson },
    edited: { [key: string]: EJson },
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("update_document", {
      connectionId,
      databaseName,
      collectionName,
      expected: JSON.stringify(expected),
      edited: JSON.stringify(edited),
      changeId,
    });
  }

  // Returns the inserted document, with the _id the server gave it.
  async insertDocument(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    document: { [key: string]: EJson },
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("insert_document", {
      connectionId,
      databaseName,
      collectionName,
      document: JSON.stringify(document),
      changeId,
    });
  }

  // Replaces a document with an edited version, provided it still is what `expected` shows.
  // Returns the document as it is afterwards.
  async replaceDocument(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    expected: { [key: string]: EJson },
    replacement: { [key: string]: EJson },
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("replace_document", {
      connectionId,
      databaseName,
      collectionName,
      expected: JSON.stringify(expected),
      replacement: JSON.stringify(replacement),
      changeId,
    });
  }

  async deleteDocument(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    id: EJson,
    changeId?: string,
  ): Promise<void> {
    await this.command("delete_document", { connectionId, databaseName, collectionName, id: JSON.stringify(id), changeId });
  }

  async previewBulkChange(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    action: BulkAction,
  ): Promise<BulkPreview> {
    return this.command("preview_bulk_change", { connectionId, databaseName, collectionName, filter, action });
  }

  async bulkChange(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    action: BulkAction,
    changeId?: string,
  ): Promise<BulkResult> {
    return this.command("bulk_change", { connectionId, databaseName, collectionName, filter, action, changeId });
  }

  // The collections of a database holding a document whose _id is `value`; `field` names where the value was found.
  async findReferenced(connectionId: string, databaseName: string, value: EJson, field: string): Promise<string[]> {
    return this.command("find_referenced", { connectionId, databaseName, value: JSON.stringify(value), field });
  }

  async findReferrers(connectionId: string, databaseName: string, collectionName: string, id: EJson): Promise<Referrers> {
    return this.command("find_referrers", { connectionId, databaseName, collectionName, id: JSON.stringify(id) });
  }

  // The changes made to a collection from the application, newest first.
  async listChanges(connectionId: string, databaseName: string, collectionName: string, limit: number): Promise<Change[]> {
    return this.command("list_changes", { connectionId, databaseName, collectionName, limit });
  }

  // Everything known to have happened to a document: the changes made here with their undos and redos, and
  // those seen while its collection was watched.
  async documentHistory(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    documentId: EJson,
  ): Promise<import("../features/timeline/timeline").DocumentHistory> {
    return this.command("document_history", { connectionId, databaseName, collectionName, documentId });
  }

  // Puts back what a change replaced, if nothing changed it since. Returns the change, marked undone.
  async undoChange(changeId: string): Promise<Change> {
    return this.command("undo_change", { changeId });
  }

  // Makes again a change that was undone.
  async redoChange(changeId: string): Promise<Change> {
    return this.command("redo_change", { changeId });
  }

  // Saved and recent filters of a collection, as stored; null when there are none.
  async getCollectionFilters(connectionId: string, databaseName: string, collectionName: string): Promise<unknown> {
    return this.command("get_collection_filters", { connectionId, databaseName, collectionName });
  }

  // Resolves when the archive is complete, or once a cancelled export has cleaned up after itself.
  async exportDatabase(
    connectionId: string,
    databaseName: string,
    request: ExportRequest,
    onProgress: (progress: ExportProgress) => void,
  ): Promise<ExportSummary> {
    const channel = new Channel<ExportProgress>();
    channel.onmessage = onProgress;

    return this.command<ExportSummary>("export_database", {
      connectionId,
      databaseName,
      ...request,
      onProgress: channel,
    });
  }

  // Resolves when the new database is complete, or once a cancelled clone has removed its partial copy.
  async cloneDatabase(
    connectionId: string,
    sourceName: string,
    targetName: string,
    operationId: string,
    onProgress: (progress: CloneProgress) => void,
  ): Promise<CloneSummary> {
    const channel = new Channel<CloneProgress>();
    channel.onmessage = onProgress;

    return this.command<CloneSummary>("clone_database", {
      connectionId,
      sourceName,
      targetName,
      operationId,
      onProgress: channel,
    });
  }

  // Copies the documents of a collection matching a filter into a collection, possibly on another connection.
  async copyDocuments(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    request: CopyRequest,
    operationId: string,
    onProgress: (progress: CopyProgress) => void,
  ): Promise<CopySummary> {
    const channel = new Channel<CopyProgress>();
    channel.onmessage = onProgress;

    return this.command<CopySummary>("copy_documents", {
      sourceConnectionId: connectionId,
      sourceDatabase: databaseName,
      sourceCollection: collectionName,
      ...request,
      operationId,
      onProgress: channel,
    });
  }

  // The format and fields of a file to import; format and delimiter are guessed when not given.
  async inspectDocumentsFile(path: string, format?: FileFormat, delimiter?: string): Promise<FileInfo> {
    return this.command("inspect_documents_file", { path, format: format ?? null, delimiter: delimiter ?? null });
  }

  // The first records of the file as the import would write them, or why each can't be.
  async previewDocumentsImport(request: DocumentsImport): Promise<{ document: EJson | null; error: string | null }[]> {
    return this.command("preview_documents_import", { request });
  }

  async importDocuments(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    request: DocumentsImport,
    operationId: string,
    onProgress: (progress: DocumentsImportProgress) => void,
  ): Promise<DocumentsImportSummary> {
    const channel = new Channel<DocumentsImportProgress>();
    channel.onmessage = onProgress;

    return this.command<DocumentsImportSummary>("import_documents", {
      connectionId,
      databaseName,
      collectionName,
      request,
      operationId,
      onProgress: channel,
    });
  }

  // Pairs the documents of two collections and compares them; with `apply`, changes the target in the same pass.
  async syncCollections(
    request: SyncRequest,
    operationId: string,
    onProgress: (progress: SyncProgress) => void,
  ): Promise<SyncReport> {
    const channel = new Channel<SyncProgress>();
    channel.onmessage = onProgress;

    return this.command<SyncReport>("sync_collections", { request, operationId, onProgress: channel });
  }

  // Exports every document matching a query to one file. `onProgress` receives the documents written so far.
  async exportDocuments(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    request: DocumentExportRequest,
    onProgress: (documents: number) => void,
  ): Promise<DocumentExportSummary> {
    const channel = new Channel<number>();
    channel.onmessage = onProgress;

    return this.command<DocumentExportSummary>("export_documents", {
      connectionId,
      databaseName,
      collectionName,
      ...request,
      onProgress: channel,
    });
  }

  // Lists what an export archive contains, without importing anything.
  async inspectArchive(path: string): Promise<ArchiveInfo> {
    return this.command<ArchiveInfo>("inspect_archive", { path });
  }

  async importDatabase(
    connectionId: string,
    request: ImportRequest,
    onProgress: (progress: ImportProgress) => void,
  ): Promise<ImportSummary> {
    const channel = new Channel<ImportProgress>();
    channel.onmessage = onProgress;

    return this.command<ImportSummary>("import_database", { connectionId, ...request, onProgress: channel });
  }

  // A database exists only while it holds a collection, so it is created together with its first one.
  async createDatabase(connectionId: string, databaseName: string, collectionName: string): Promise<void> {
    await this.command("create_database", { connectionId, databaseName, collectionName });
  }

  // Copies the database under the new name and deletes the original once the copy is verified.
  // Cancelling is possible while it copies; the summary then says so and nothing has changed.
  async renameDatabase(
    connectionId: string,
    sourceName: string,
    request: RenameRequest,
    onProgress: (progress: CloneProgress) => void,
  ): Promise<RenameSummary> {
    const channel = new Channel<CloneProgress>();
    channel.onmessage = onProgress;

    return this.command<RenameSummary>("rename_database", {
      connectionId,
      sourceName,
      ...request,
      onProgress: channel,
    });
  }

  async dropDatabase(connectionId: string, databaseName: string): Promise<void> {
    await this.command("drop_database", { connectionId, databaseName });
  }

  async collectionStats(connectionId: string, databaseName: string, collectionName: string): Promise<CollectionStats> {
    return this.command<CollectionStats>("collection_stats", { connectionId, databaseName, collectionName });
  }

  async databaseStats(connectionId: string, databaseName: string): Promise<DatabaseStats> {
    return this.command<DatabaseStats>("database_stats", { connectionId, databaseName });
  }

  async createCollection(connectionId: string, databaseName: string, collection: NewCollection): Promise<void> {
    await this.command("create_collection", { connectionId, databaseName, collection });
  }

  // Deletes a collection or a view.
  async dropCollection(connectionId: string, databaseName: string, collectionName: string): Promise<void> {
    await this.command("drop_collection", { connectionId, databaseName, collectionName });
  }

  // Gives a collection another name in the same database; refused when the name is taken.
  async renameCollection(connectionId: string, databaseName: string, collectionName: string, newName: string): Promise<void> {
    await this.command("rename_collection", { connectionId, databaseName, collectionName, newName });
  }

  // Asks a running export, import, clone or rename to stop, by the id it was started with.
  async cancelOperation(operationId: string): Promise<void> {
    await this.command("cancel_operation", { operationId });
  }

  // The server's version and kind, for the status bar.
  async serverInfo(connectionId: string): Promise<{ version: string | null; topology: string }> {
    return this.command("server_info", { connectionId });
  }

  // What the server is doing now; ownOnly says the user may see only their own operations.
  async currentOperations(connectionId: string): Promise<{ operations: ServerOperation[]; ownOnly: boolean }> {
    return this.command("current_operations", { connectionId });
  }

  // Asks the server to stop an operation, which it does at its next chance.
  async killOperation(connectionId: string, opid: EJson): Promise<void> {
    await this.command("kill_operation", { connectionId, opid });
  }

  // The collections of a database and the references found between them, from samples.
  async relationDiagram(connectionId: string, databaseName: string): Promise<Diagram> {
    return this.command("relation_diagram", { connectionId, databaseName });
  }

  async listSearchIndexes(connectionId: string, databaseName: string, collectionName: string): Promise<SearchIndexes> {
    return this.command("list_search_indexes", { connectionId, databaseName, collectionName });
  }

  // `definition` is Extended JSON text; `kind` is "search" or "vectorSearch".
  async createSearchIndex(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    name: string,
    kind: string,
    definition: string,
  ): Promise<void> {
    return this.command("create_search_index", { connectionId, databaseName, collectionName, name, kind, definition });
  }

  async updateSearchIndex(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    name: string,
    definition: string,
  ): Promise<void> {
    return this.command("update_search_index", { connectionId, databaseName, collectionName, name, definition });
  }

  async dropSearchIndex(connectionId: string, databaseName: string, collectionName: string, name: string): Promise<void> {
    return this.command("drop_search_index", { connectionId, databaseName, collectionName, name });
  }

  // Starts sending the collection's changes as "collection-change" events, tagged with `watchId`.
  async watchCollection(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    watchId: string,
    operations: string[],
    fullDocument: boolean,
  ): Promise<void> {
    return this.command("watch_collection", {
      connectionId,
      databaseName,
      collectionName,
      watchId,
      operations,
      fullDocument,
    });
  }

  async stopWatch(watchId: string): Promise<void> {
    return this.command("stop_watch", { watchId });
  }

  // GridFS buckets: names whose .files and .chunks collections both exist.
  async listGridFsBuckets(connectionId: string, databaseName: string): Promise<string[]> {
    return this.command("list_gridfs_buckets", { connectionId, databaseName });
  }

  async listGridFsFiles(
    connectionId: string,
    databaseName: string,
    bucketName: string,
    search: string,
    skip: number,
    limit: number,
  ): Promise<FilePage> {
    return this.command("list_gridfs_files", { connectionId, databaseName, bucketName, search, skip, limit });
  }

  // Stores a file of the disk; returns its id.
  async uploadGridFsFile(
    connectionId: string,
    databaseName: string,
    bucketName: string,
    path: string,
    filename: string | null,
  ): Promise<EJson> {
    return this.command("upload_gridfs_file", { connectionId, databaseName, bucketName, path, filename });
  }

  // `id` is the file's id as Extended JSON text; returns the bytes written.
  async downloadGridFsFile(
    connectionId: string,
    databaseName: string,
    bucketName: string,
    id: string,
    path: string,
  ): Promise<number> {
    return this.command("download_gridfs_file", { connectionId, databaseName, bucketName, id, path });
  }

  async renameGridFsFile(
    connectionId: string,
    databaseName: string,
    bucketName: string,
    id: string,
    filename: string,
  ): Promise<void> {
    return this.command("rename_gridfs_file", { connectionId, databaseName, bucketName, id, filename });
  }

  async deleteGridFsFile(connectionId: string, databaseName: string, bucketName: string, id: string): Promise<void> {
    return this.command("delete_gridfs_file", { connectionId, databaseName, bucketName, id });
  }

  async getValidation(connectionId: string, databaseName: string, collectionName: string): Promise<Validation> {
    return this.command("get_validation", { connectionId, databaseName, collectionName });
  }

  // How many stored documents the rules (Extended JSON text) would refuse, without applying them.
  async checkValidation(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    validator: string,
  ): Promise<ValidationCheck> {
    return this.command("check_validation", { connectionId, databaseName, collectionName, validator });
  }

  // An empty validator removes the rules.
  async setValidation(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    validator: string,
    level: string,
    action: string,
  ): Promise<void> {
    return this.command("set_validation", { connectionId, databaseName, collectionName, validator, level, action });
  }

  async profilerSettings(connectionId: string, databaseName: string): Promise<ProfilerSettings> {
    return this.command("profiler_settings", { connectionId, databaseName });
  }

  async setProfiler(connectionId: string, databaseName: string, level: number, slowms: number): Promise<void> {
    return this.command("set_profiler", { connectionId, databaseName, level, slowms });
  }

  // What the profiler recorded on a database, newest first.
  async profiledOperations(connectionId: string, databaseName: string, minMillis: number): Promise<ProfiledOperation[]> {
    return this.command("profiled_operations", { connectionId, databaseName, minMillis });
  }

  // The server's counters, read again every second for the performance charts.
  async serverMetrics(connectionId: string): Promise<ServerMetrics> {
    return this.command("server_metrics", { connectionId });
  }

  // The queries run, newest first, as the frontend wrote them (see features/queryHistory).
  async listQueryHistory(): Promise<unknown> {
    return this.command("list_query_history");
  }

  async recordQuery(entry: unknown): Promise<void> {
    return this.command("record_query", { entry });
  }

  async removeQuery(id: string): Promise<void> {
    return this.command("remove_query", { id });
  }

  async clearQueryHistory(): Promise<void> {
    return this.command("clear_query_history");
  }

  // Every field of a collection's documents with its types, from a random sample of `sample` documents.
  // How the values of these fields spread, from a random sample of the documents the filter matches.
  async profileColumns(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    fields: string[],
  ): Promise<ColumnProfile[]> {
    return this.command("profile_columns", { connectionId, databaseName, collectionName, filter, fields });
  }

  async analyzeSchema(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filter: string,
    sample: number,
  ): Promise<CollectionSchema> {
    return this.command("analyze_schema", { connectionId, databaseName, collectionName, filter, sample });
  }

  // Runs one statement of the shell, as parseStatement reads it, on a database.
  async runShell(connectionId: string, databaseName: string, call: unknown): Promise<ShellResult> {
    return this.command("run_shell", { connectionId, databaseName, call });
  }

  // What a statement would do, worked out without doing it; null when it only reads or can't be worked out.
  async previewShell(connectionId: string, databaseName: string, call: unknown): Promise<WritePreview | null> {
    return this.command("preview_shell", { connectionId, databaseName, call });
  }

  // The first results of a pipeline (Extended JSON text), on a sample of the first documents when given one.
  async aggregatePreview(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    pipeline: string,
    sample: number | null,
    limit: number,
  ): Promise<AggregateResult> {
    return this.command("aggregate_preview", {
      connectionId,
      databaseName,
      collectionName,
      pipeline,
      sample,
      limit,
    });
  }

  // Runs a whole pipeline; one ending with $out or $merge writes.
  async aggregateRun(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    pipeline: string,
  ): Promise<AggregateResult> {
    return this.command("aggregate_run", { connectionId, databaseName, collectionName, pipeline });
  }

  async getSavedPipelines(connectionId: string, databaseName: string, collectionName: string): Promise<unknown> {
    return this.command("get_saved_pipelines", { connectionId, databaseName, collectionName });
  }

  async setSavedPipelines(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    pipelines: unknown,
  ): Promise<void> {
    await this.command("set_saved_pipelines", { connectionId, databaseName, collectionName, pipelines });
  }

  // The roles defined on this database, beside MongoDB's built-in ones.
  async listRoles(connectionId: string, databaseName: string): Promise<CustomRole[]> {
    return this.command("list_roles", { connectionId, databaseName });
  }

  // Creates a role, or replaces the permissions and inherited roles of an existing one.
  async saveRole(
    connectionId: string,
    databaseName: string,
    name: string,
    privileges: Privilege[],
    roles: RoleRef[],
    creating: boolean,
  ): Promise<void> {
    await this.command("save_role", { connectionId, databaseName, name, privileges, roles, creating });
  }

  async dropRole(connectionId: string, databaseName: string, name: string): Promise<void> {
    await this.command("drop_role", { connectionId, databaseName, name });
  }

  async listUsers(connectionId: string, databaseName: string): Promise<UsersOverview> {
    return this.command<UsersOverview>("list_users", { connectionId, databaseName });
  }

  async createUser(
    connectionId: string,
    databaseName: string,
    name: string,
    password: string,
    roles: RoleRef[],
  ): Promise<void> {
    await this.command("create_user", { connectionId, databaseName, name, password, roles });
  }

  // Replaces the user's roles with the given ones.
  async updateUserRoles(connectionId: string, databaseName: string, name: string, roles: RoleRef[]): Promise<void> {
    await this.command("update_user_roles", { connectionId, databaseName, name, roles });
  }

  // Sets a new password, leaving the user's roles as they are.
  async changeUserPassword(connectionId: string, databaseName: string, name: string, password: string): Promise<void> {
    await this.command("change_user_password", { connectionId, databaseName, name, password });
  }

  async dropUser(connectionId: string, databaseName: string, name: string): Promise<void> {
    await this.command("drop_user", { connectionId, databaseName, name });
  }

  async listIndexes(connectionId: string, databaseName: string, collectionName: string): Promise<IndexInfo[]> {
    return this.command<IndexInfo[]>("list_indexes", { connectionId, databaseName, collectionName });
  }

  // Resolves to the name of the created index, once the server has finished building it.
  async createIndex(connectionId: string, databaseName: string, collectionName: string, index: NewIndex): Promise<string> {
    return this.command<string>("create_index", { connectionId, databaseName, collectionName, index });
  }

  async dropIndex(connectionId: string, databaseName: string, collectionName: string, indexName: string): Promise<void> {
    await this.command("drop_index", { connectionId, databaseName, collectionName, indexName });
  }

  // The stored filters of every collection: connection id -> "database.collection" -> filters.
  async listCollectionFilters(): Promise<unknown> {
    return this.command("list_collection_filters");
  }

  async setCollectionFilters(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    filters: unknown,
  ): Promise<void> {
    await this.command("set_collection_filters", { connectionId, databaseName, collectionName, filters });
  }

  // How the collections, indexes and options of `target` differ from those of `source`.
  async compareSchemas(source: DatabaseRef, target: DatabaseRef): Promise<CollectionDiff[]> {
    return this.command("compare_schemas", {
      sourceConnectionId: source.connectionId,
      sourceDatabase: source.database,
      targetConnectionId: target.connectionId,
      targetDatabase: target.database,
    });
  }

  // Makes `target` like `source` in what is chosen; each change succeeds or fails on its own.
  async applySchemaChanges(
    source: DatabaseRef,
    target: DatabaseRef,
    changes: SchemaChange[],
  ): Promise<{ ok: boolean; message: string }[]> {
    return this.command("apply_schema_changes", {
      sourceConnectionId: source.connectionId,
      sourceDatabase: source.database,
      targetConnectionId: target.connectionId,
      targetDatabase: target.database,
      changes,
    });
  }

  async listBackupPlans(): Promise<BackupPlanStatus[]> {
    return this.command("list_backup_plans");
  }

  // Adds a plan, or changes one while keeping its history.
  async saveBackupPlan(plan: BackupPlan): Promise<void> {
    await this.command("save_backup_plan", { plan });
  }

  async deleteBackupPlan(id: string): Promise<void> {
    await this.command("delete_backup_plan", { id });
  }

  async runBackupNow(id: string): Promise<BackupRun> {
    return this.command("run_backup_now", { id });
  }

  // The archives of a database in a folder, newest first.
  async listBackupFiles(folder: string, database: string): Promise<BackupFile[]> {
    return this.command("list_backup_files", { folder, database });
  }

  // Saved filters exported to a file, to share with a team.
  async writeFiltersFile(path: string, contents: unknown): Promise<void> {
    await this.command("write_filters_file", { path, contents });
  }

  async readFiltersFile(path: string): Promise<string> {
    return this.command("read_filters_file", { path });
  }

  // Returns the document as it is after the update.
  async updateField(
    connectionId: string,
    databaseName: string,
    collectionName: string,
    update: FieldUpdate,
    changeId?: string,
  ): Promise<{ [key: string]: EJson }> {
    return this.command("update_field", {
      connectionId,
      databaseName,
      collectionName,
      id: JSON.stringify(update.id),
      path: update.path,
      expected: JSON.stringify(update.expected),
      value: JSON.stringify(update.value),
      changeId,
    });
  }
}

export const mongoApiService = new MongoApiService();
export default mongoApiService;
