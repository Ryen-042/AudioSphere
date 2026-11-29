import { useEffect, useState } from "react";
import { errorMessage } from "./api.ts";
import type { Api } from "./api.ts";
import { DetailsDialog } from "./DetailsDialog.tsx";
import type { FileDetailsInfo, MetaKey, Metadata, Source } from "./types.ts";

interface Props {
  api: Api;
  source: Source;
  /** Why the file cannot be changed right now (a running task uses it), or null. */
  blocked: string | null;
  /** The file was changed: its new library entry, and the project's details (they follow the file they came from). */
  onWritten(source: Source, metadata: Metadata): void;
  /** These details became the project's (the file itself was not touched). */
  onUsed(metadata: Metadata): void;
  onError(message: string): void;
  onClose(): void;
}

type Cover = { mode: "keep" } | { mode: "remove" } | { mode: "set"; picture: string };

/** The details written in one imported file: edit them and save them into the file, or just use them for exports. */
export function FileDetails({ api, source, blocked, onWritten, onUsed, onError, onClose }: Props) {
  const [info, setInfo] = useState<FileDetailsInfo | null>(null);
  const [cover, setCover] = useState<Cover>({ mode: "keep" });
  const [working, setWorking] = useState(false);

  useEffect(() => {
    api.file_details(source.id).then(setInfo).catch((error) => {
      onError(errorMessage(error));
      onClose();
    });
  }, [api, source.id, onError, onClose]);

  if (info === null) return null;
  const shown = cover.mode === "keep" ? info.cover : cover.mode === "set" ? cover.picture : null;
  const send = (): string | null => (cover.mode === "keep" ? "keep" : cover.mode === "set" ? cover.picture : null);
  const run = async (work: () => Promise<void>) => {
    setWorking(true);
    try {
      await work();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setWorking(false);
    }
  };
  const cannotSave = info.reason ?? blocked;

  return (
    <DetailsDialog
      heading={`Details of ${info.name}`}
      intro={
        <>
          What the file says about itself. <b>Save into the file</b> writes it into the file on your disk (the sound is not
          changed); <b>Use for the export</b> only changes what the next export writes.
        </>
      }
      fields={info.fields}
      cover={shown}
      onChooseCover={() =>
        void run(async () => {
          const picture = await api.choose_picture();
          if (picture) setCover({ mode: "set", picture });
        })
      }
      onRemoveCover={() => setCover({ mode: "remove" })}
      extra={cannotSave ? <p className="warn">{cannotSave}</p> : undefined}
      onClose={onClose}
      actions={(draft: Record<MetaKey, string>) => (
        <>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={working}
            title="The next export writes these details. The file itself is not changed."
            onClick={() =>
              void run(async () => {
                onUsed(await api.use_file_details(source.id, draft, send()));
                onClose();
              })
            }
          >
            Use for the export
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={working || cannotSave !== null}
            title={cannotSave ?? "Writes the details into the file on your disk"}
            onClick={() =>
              void run(async () => {
                const done = await api.write_file_details(source.id, draft, send());
                if (!done.saved) return; // declined in the question
                onWritten(done.source, done.metadata);
                onClose();
              })
            }
          >
            Save into the file…
          </button>
        </>
      )}
    />
  );
}
