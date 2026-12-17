import { createServer as createNetServer } from "node:net";

/**
 * Allocate an ephemeral free TCP port on loopback so Vite never receives
 * `port: 0` (which Vite 7 treats as falsy and falls back to default port 5173).
 */
export function allocLoopbackPort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}
