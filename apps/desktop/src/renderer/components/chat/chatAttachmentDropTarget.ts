export type AgentChatAttachmentDropTarget = {
  canHandle: (dataTransfer: DataTransfer) => boolean;
  handle: (dataTransfer: DataTransfer) => void;
  /** Stage files and resolve to true only if every file staged successfully. */
  attachFiles?: (files: readonly File[]) => Promise<boolean>;
};
