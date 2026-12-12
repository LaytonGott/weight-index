// Production bundle for local integration tests only. No public interface.
import { createServer } from "node:http";
import process from "node:process";
import next from "next";

if (!process.send || !process.env.DATABASE_URL?.startsWith("postgres://test_web:")) {
  throw new Error("Missing test harness");
}
process.once("disconnect", () => process.exit(0));
const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  process.env.REGISTRY_ORIGIN = "http://127.0.0.1:" + port;
  process.send(port);
});
