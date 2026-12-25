export function openCodeEventStream(
  server: Bun.Server<undefined>,
  request: Request,
  streams: Set<ReadableStreamDefaultController<Uint8Array>>,
): Response {
  server.timeout(request, 0);
  let controller: ReadableStreamDefaultController<Uint8Array>;
  return new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      streams.add(stream);
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        id: crypto.randomUUID(), created: Date.now(), type: "server.connected", data: {},
      })}\n\n`));
    },
    cancel() { streams.delete(controller); },
  }), { headers: { "content-type": "text/event-stream" } });
}
