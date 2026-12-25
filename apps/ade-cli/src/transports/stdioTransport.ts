import { Buffer } from "node:buffer";
import type { JsonRpcTransport } from "../jsonrpc";

/** `earlyInput`: what was read from stdin before there was a server for it. */
export function createStdioTransport(earlyInput: readonly Buffer[] = []): JsonRpcTransport {
  return {
    onData(callback) {
      for (const chunk of earlyInput) callback(chunk);
      process.stdin.on("data", (chunk) => {
        callback(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      // A listener alone does not restart an input that was paused.
      process.stdin.resume();
    },
    write(data) {
      process.stdout.write(data);
    },
    close() {
      process.stdin.pause();
    },
  };
}
