// The local checks send_message makes before it uploads anything (src/cloud/attachments.ts): the per-file limit of
// 100 MiB (104857600 bytes, inclusive), the recheck when a file is opened for the upload, and the rejection of a file
// that becomes shorter while it is being read. No API or Worker is involved: these are the checks that run first.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_ATTACHMENT_BYTES,
  inspectAttachments,
  openAttachment,
} from '../../src/cloud/attachments.js';
import { AttachmentTooLargeError, ValidationError } from '../../src/errors/index.js';

const MAX_BYTES = 100 * 1024 * 1024;

describe('attachment limits checked locally before an upload', () => {
  let workDir: string;

  /** A file of `size` bytes that takes no disk space (a sparse file: its content is read as zeros). */
  async function sparseFile(name: string, size: number): Promise<string> {
    const file = path.join(workDir, name);
    await fs.writeFile(file, '');
    await fs.truncate(file, size);
    return file;
  }

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-comm-local-attachments-'));
  });

  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  it('uses the server default of 104857600 bytes (100 MiB) per file', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(MAX_BYTES);
  });

  it('accepts a file of exactly 100 MiB and opens it with a size-carrying streaming reader', async () => {
    const exact = await sparseFile('exactly-100mib.bin', MAX_BYTES);

    const [file] = await inspectAttachments([exact]);
    expect(file).toMatchObject({ absolutePath: exact, name: 'exactly-100mib.bin', contentType: 'application/octet-stream' });

    const reader = await openAttachment(file!, 'attachments[0]');
    try {
      expect(reader.size).toBe(MAX_BYTES);
      // The reader is a raw stream of the file, not one buffer of its whole content.
      const iterator = reader.chunks[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value).toBeInstanceOf(Uint8Array);
      expect(first.value!.length).toBeLessThanOrEqual(256 * 1024);
    } finally {
      await reader.close();
    }
  });

  it('rejects one byte over 100 MiB while inspecting, before any upload', async () => {
    const tooLarge = await sparseFile('over-100mib.bin', MAX_BYTES + 1);

    const error = await inspectAttachments([tooLarge]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AttachmentTooLargeError);
    expect(error).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      statusCode: 413,
      message: `Attachment '${tooLarge}' exceeds maximum size of 104857600 bytes`,
    });
  });

  it('rechecks the size when the file is opened: a file grown past 100 MiB after the inspection is refused', async () => {
    const growing = await sparseFile('growing.bin', 1);
    const [file] = await inspectAttachments([growing]);

    await fs.truncate(growing, MAX_BYTES + 1);
    const error = await openAttachment(file!, 'attachments[0]').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AttachmentTooLargeError);
    expect(error).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      statusCode: 413,
      message: `Attachment '${growing}' exceeds maximum size of 104857600 bytes`,
    });
  });

  it('fails a file that becomes shorter while it is being read', async () => {
    const shrinking = await sparseFile('shrinking.bin', 4096);
    const [file] = await inspectAttachments([shrinking]);
    const reader = await openAttachment(file!, 'attachments[0]');

    await fs.truncate(shrinking, 0);
    const readAll = async () => {
      for await (const _chunk of reader.chunks) {
        // read to the end
      }
    };
    try {
      const error = await readAll().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(
        `Validation failed for field 'attachments[0]': '${shrinking}' became shorter while it was being uploaded`,
      );
    } finally {
      await reader.close();
    }
  });
});
