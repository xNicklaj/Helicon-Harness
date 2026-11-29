// Bundles the extension to CommonJS (what VS Code loads) and ships harness-mcp as its own file.
import { build } from "esbuild";
const shared = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: true,
  define: { "import.meta.url": "__importMetaUrl" },
  banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
};
await build({ ...shared, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] });
await build({ ...shared, entryPoints: ["../core/src/mcp/harness-mcp.ts"], outfile: "dist/harness-mcp.js" });
