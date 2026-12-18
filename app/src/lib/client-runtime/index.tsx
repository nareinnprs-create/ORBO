/**
 * Wave 3 module 7 — client-runtime (barrel).
 *
 * The one import surface the app uses in place of the retired packages. Every symbol the app
 * imported from `@copilotkit/react-core/v2` is re-exported here; the renderer package's names
 * come from `./a2ui`.
 */

export {
  type A2UIClientEventMessage,
  A2UIProvider,
  A2UIRenderer,
  basicCatalog,
  Catalog,
  type ReactComponentImplementation,
  type ServerToClientMessage,
  useA2UIActions,
} from "./a2ui";
export {
  type Attachment,
  type AttachmentModality,
  type AttachmentSource,
  type AttachmentsConfig,
  type AttachmentUploadError,
  formatFileSize,
  getModalityFromMimeType,
  matchesAcceptFilter,
  type UseAttachmentsReturn,
  useAttachments,
} from "./attachments";
export { CopilotChat } from "./chat";
export * from "./core";
export {
  generativeUiDocument,
  OpenGenerativeUIActivityRenderer,
  type OpenGenerativeUIContent,
} from "./generative-ui";
export {
  CopilotChatConfigurationProvider,
  CopilotKitAgentIdContext,
  CopilotKitContext,
  type CopilotKitContextValue,
  CopilotKitProvider,
  type CopilotKitProviderProps,
  defineToolCallRenderer,
  EMPTY_SET,
  type InferRenderProps,
  type ReactFrontendTool,
  type ReactFrontendToolRenderProps,
  type ReactHumanInTheLoop,
  type RenderToolCompleteProps,
  type RenderToolExecutingProps,
  type RenderToolInProgressProps,
  type RenderToolProps,
  UseAgentUpdate,
  type UseRenderToolCallProps,
  useAgent,
  useCopilotChatConfiguration,
  useCopilotKit,
  useDefaultAgentId,
  useFrontendTool,
  useFrontendTools,
  useHumanInTheLoop,
  useRenderActivityMessage,
  useRenderTool,
  useRenderToolCall,
} from "./react";
