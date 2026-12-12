// Boundary: shared Composer attachment presentation.

import type { TurnAttachment } from "../../local-backend/contracts";
import { FileTypeIcon } from "../files/FileTypeIcon";

export function AttachmentTypeIcon({
  attachment,
}: {
  attachment: TurnAttachment;
}) {
  return (
    <span className="attachment-type-icon">
      <FileTypeIcon
        kind={attachment.entryKind === "directory" ? "directory" : "file"}
        name={attachment.name}
      />
    </span>
  );
}
