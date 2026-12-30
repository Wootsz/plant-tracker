// Lets Node import .html files as text, like Wrangler does.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
registerHooks({ load: (url, ctx, next) => url.endsWith(".html")
  ? { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))}` } : next(url, ctx) });
