import { ExternalLink, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type EJson, type Referrers } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import type { FilterState } from "../documents/savedFilters";
import { filterOn } from "./references";

type Loaded = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; result: Referrers };

interface ReferrersDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The _id of the document to find references to.
  id: EJson;
  onOpen: (collection: string, filter: FilterState) => void;
  onClose: () => void;
}

// The documents of the database that refer to one document, by collection and field.
export function ReferrersDialog({ connectionId, database, collection, id, onOpen, onClose }: ReferrersDialogProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .findReferrers(connectionId, database, collection, id)
      .then((result) => !cancelled && setLoaded({ status: "ready", result }))
      .catch((cause) => !cancelled && setLoaded({ status: "error", message: errorMessage(cause, "Failed to look for references") }));

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection, id]);

  return (
    <Dialog
      open
      onClose={onClose}
      title="Documents that refer to this one"
      description={`Fields of the collections of ${database} that hold this document's _id.`}
    >
      <div className="space-y-3 px-5 py-4 text-xs">
        <p className="truncate font-mono">
          <span className="font-sans text-muted">_id </span>
          <ChipValue value={id} />
        </p>

        {loaded.status === "loading" && (
          <p className="flex items-center gap-1.5 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Looking through the collections…
          </p>
        )}
        {loaded.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}

        {loaded.status === "ready" && (
          <>
            {loaded.result.referrers.length === 0 ? (
              <p className="text-muted">Nothing refers to it.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {loaded.result.referrers.map((referrer) => (
                  <li key={`${referrer.collection}/${referrer.field}`} className="flex items-center gap-3 px-3 py-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono">
                      {referrer.collection}
                      <span className="text-subtle">.</span>
                      {referrer.field}
                    </span>
                    <span className="shrink-0 text-muted">
                      {referrer.count.toLocaleString(LOCALE)} {referrer.count === 1 ? "document" : "documents"}
                    </span>
                    <Button
                      variant="ghost"
                      className="h-6 shrink-0 px-2 text-xs"
                      onClick={() => {
                        onOpen(referrer.collection, filterOn(referrer.field, id));
                        onClose();
                      }}
                    >
                      <ExternalLink className="size-3.5" />
                      Open
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-subtle">
              Looked in {loaded.result.collections} {loaded.result.collections === 1 ? "collection" : "collections"}, in the
              fields seen in a sample of each.
              {loaded.result.stoppedEarly && " It stopped before the last ones, as it was taking long."}
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}
