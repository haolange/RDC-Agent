/**
 * Headings main writes into a tool result's model-facing text after storing its evidence. They are protocol text for
 * the model, not interface copy: the renderer recognizes the receipt block by the same strings and keeps it off the
 * card summary, so both sides read them from here.
 */
export const TOOL_RECEIPT_IMAGE_EVIDENCE_HEADING =
  "Image evidence (cite and grant this result's ref: it brings a reviewer every image listed here, " +
  "including a region read's source):";
/** Opens each line that states why a listed result's evidence pixels were not kept. */
export const TOOL_RECEIPT_EVIDENCE_GAP_PREFIX = 'Source image not kept as evidence: ';
export const TOOL_RECEIPT_DECODED_TEXT_HEADING =
  'Decoded tool text: call artifact_read with one of the following exact selections, ' +
  'then follow its next cursor. These select returned text blocks, not omitted source-file ranges or domain validation.';
