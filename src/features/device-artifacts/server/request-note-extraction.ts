import "server-only";
import { inngest } from "@/inngest/client";

// Kept apart from the Inngest function module, which registers a function and
// loads the notes agent on import. Callers only need to send the event.
export const EXTRACT_EVENT = "device-artifact/notes.extract.requested" as const;

/**
 * Ask the extractor to process the documentation of several device artifacts,
 * in one event batch.
 *
 * Best-effort: note extraction is a background enhancement, so a failure to
 * enqueue (for example, an unreachable event bus) is logged, never thrown. It
 * must not fail the caller: an artifact create mutation or an integration sync.
 */
export async function requestArtifactNoteExtractions(
  deviceArtifactIds: string[],
): Promise<void> {
  if (deviceArtifactIds.length === 0) return;
  try {
    await inngest.send(
      deviceArtifactIds.map((deviceArtifactId) => ({
        name: EXTRACT_EVENT,
        data: { deviceArtifactId },
      })),
    );
  } catch (err) {
    console.error(
      `Failed to enqueue note extraction for device artifacts ${deviceArtifactIds.join(", ")}`,
      err,
    );
  }
}

/** Ask the extractor to process one device artifact's documentation. */
export function requestArtifactNoteExtraction(
  deviceArtifactId: string,
): Promise<void> {
  return requestArtifactNoteExtractions([deviceArtifactId]);
}
