export async function collectChunks(read: (offset: number) => Promise<unknown>): Promise<Uint8Array> {
  let bytes: Uint8Array | undefined;
  let offset = 0;
  for (;;) {
    const reply = (await read(offset)) as {
      data: string;
      offset: number;
      totalBytes: number;
      nextOffset: number | null;
    };
    if (
      !reply ||
      typeof reply.data !== "string" ||
      reply.offset !== offset ||
      !Number.isSafeInteger(reply.totalBytes) ||
      reply.totalBytes < offset
    ) {
      throw new Error("内容分块无效");
    }
    bytes ??= new Uint8Array(reply.totalBytes);
    const block = Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0));
    const end = offset + block.length;
    if (
      bytes.length !== reply.totalBytes ||
      end > bytes.length ||
      reply.nextOffset !== (end === bytes.length ? null : end) ||
      (end === offset && end !== bytes.length)
    ) {
      throw new Error("内容分块不连续");
    }
    bytes.set(block, offset);
    if (reply.nextOffset === null) return bytes;
    offset = reply.nextOffset;
  }
}
