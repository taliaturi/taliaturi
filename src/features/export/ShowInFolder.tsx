import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { errorMessage } from "../../lib/format";

// Opens the folder of a file just written, with the file selected, in the system's file explorer.
export function ShowInFolder({ path }: { path: string }) {
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      {error && <span className="mr-auto text-xs text-danger">{error}</span>}
      <Button
        onClick={() => {
          revealItemInDir(path)
            .then(() => setError(null))
            .catch((cause) => setError(errorMessage(cause, "Failed to open the folder")));
        }}
      >
        <FolderOpen className="size-3.5" />
        Show in folder
      </Button>
    </>
  );
}
