import { resolveAttachmentFile } from '../../shared/protocol/attachments';

/**
 * Picks supported attachment files from a file picker, paste, or drop event.
 * A batch that would exceed `maxAttachments` is rejected whole; otherwise
 * unsupported files are dropped with an error naming them while supported files
 * still stage.
 */
export function pickAttachmentFiles(
  files: readonly File[],
  stagedCount: number,
  maxAttachments: number
): { files: File[]; error?: string } {
  if (files.length === 0) return { files: [] };

  if (stagedCount + files.length > maxAttachments) {
    return {
      files: [],
      error: `Maximum ${maxAttachments} attachments allowed. You can add ${Math.max(0, maxAttachments - stagedCount)} more.`,
    };
  }

  const accepted: File[] = [];
  const rejectedNames: string[] = [];

  for (const file of files) {
    if (resolveAttachmentFile(file.name, file.type) !== null) {
      accepted.push(file);
    } else {
      rejectedNames.push(file.name || file.type || 'unnamed file');
    }
  }

  if (rejectedNames.length === 0) {
    return { files: accepted };
  }

  const error =
    rejectedNames.length === 1
      ? `Unsupported file type: ${rejectedNames[0]}`
      : `Unsupported file types: ${rejectedNames.join(', ')}`;

  return { files: accepted, error };
}

/** Supported attachment files present on the clipboard (pasted screenshots or copied files). */
export function clipboardAttachmentFiles(clipboardData: DataTransfer): File[] {
  const fromFiles = Array.from(clipboardData.files).filter(
    file => resolveAttachmentFile(file.name, file.type) !== null
  );
  if (fromFiles.length > 0) return fromFiles;

  // Some browsers expose pasted files only through `items`.
  return Array.from(clipboardData.items)
    .filter(entry => entry.kind === 'file')
    .map(entry => entry.getAsFile())
    .filter(
      (file): file is File => file !== null && resolveAttachmentFile(file.name, file.type) !== null
    );
}
