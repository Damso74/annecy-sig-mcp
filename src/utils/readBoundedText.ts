export class BodyTooLargeError extends Error {}

export async function readBoundedText(
  message: Request | Response, maxBytes: number, signal: AbortSignal,
): Promise<{ text: string; bytes: number }> {
  signal.throwIfAborted();
  const body = message.body;
  if (Number(message.headers.get("content-length")) > maxBytes) {
    void body?.cancel().catch(() => {});
    throw new BodyTooLargeError();
  }
  if (!body) return { text: "", bytes: 0 };

  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return { text: text + decoder.decode(), bytes };
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new BodyTooLargeError();
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
