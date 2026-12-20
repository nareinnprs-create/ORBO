/**
 * The attachment limits and classification rules, re-exported from the one place they are declared.
 *
 * `shared/` is where the server checks the same limits, so a change to a number or a rule changes
 * both sides at once. This file exists so the browser code keeps importing through `@/`, and so the
 * path to `shared/` is written down once rather than in every composer file that needs it.
 */
export {
  ACCEPTED_IMAGE_MIME,
  ACCEPTED_TEXT_MIME,
  ACCEPTED_VIDEO_MIME,
  type AttachmentKind,
  type AttachmentPart,
  type AttachmentSource,
  attachmentUrl,
  classifyAttachment,
  HIDDEN_FILES_TRIGGER,
  HIDDEN_FILES_TRIGGER_CHAR,
  hiddenFilesQuery,
  isHiddenPath,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EXTRACTED_CHARACTERS,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_INLINE_BYTES,
  MAX_VIDEO_SIGNED_BYTES,
  MAX_VIDEOS_PER_MESSAGE,
  mayBeTruncatedForModel,
  mediaTypeOf,
  namesNoFormat,
  shouldClaimPaste,
  videoUploadTier,
} from "../../../../shared/attachments";
