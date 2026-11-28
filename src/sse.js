/**
 * Simple Server-Sent Events (SSE) hub for pushing real-time progress and logs
 * from background migration/deduplication tasks to the local browser UI.
 */
export class SSEHub {
  constructor() {
    this.clients = new Set();
  }

  addClient(res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const client = { res };
    this.clients.add(client);

    // Send initial ping so browser immediately knows the stream is live
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        this.clients.delete(client);
      }
    }, 20000);

    res.on('close', () => {
      clearInterval(keepAlive);
      this.clients.delete(client);
    });
  }

  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      try {
        client.res.write(payload);
      } catch {
        this.clients.delete(client);
      }
    }
  }
}
