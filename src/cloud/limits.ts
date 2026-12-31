/** docs/cloud-architecture.md §9 `MAX_ATTACHMENT_BYTES`: 100 MiB (104857600 bytes, inclusive) per file. */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** docs/api.yaml `sendMessage.attachments.maxItems`. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
