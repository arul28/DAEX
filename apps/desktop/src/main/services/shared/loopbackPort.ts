import type http from "node:http";

const PORT_WAIT_MS = 500;
const PORT_RETRY_MS = 25;

export function isAddressInUseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "EADDRINUSE") return true;
  return error instanceof Error && (
    error.message.includes("EADDRINUSE") || error.message.includes("address already in use")
  );
}

function listenOnce(server: http.Server, host: "127.0.0.1" | "::1", port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      server.off("listening", onListening);
      server.off("error", onError);
      server.off("close", onClose);
    };
    const onListening = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("The sign-in's callback server closed before it started."));
    };
    server.once("error", onError);
    server.once("close", onClose);
    // Not `listen`'s callback: a try that fails would leave it on the server for the next try.
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * Listens on a sign-in's fixed callback port. The system can hold the port for
 * a moment after the last sign-in's listener closed, so a port in use is asked
 * for again for a short time before it counts as another app's.
 */
export async function listenOnLoopbackPort(
  server: http.Server,
  host: "127.0.0.1" | "::1",
  port: number,
  stopped: () => boolean = () => false,
): Promise<void> {
  const deadline = Date.now() + PORT_WAIT_MS;
  for (;;) {
    try {
      return await listenOnce(server, host, port);
    } catch (error) {
      if (!isAddressInUseError(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, PORT_RETRY_MS));
      if (stopped()) throw error;
    }
  }
}
