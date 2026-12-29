// dist/cjs needs its own package.json so Node reads those files as CommonJS
// (the package root says "type": "module").
import { writeFileSync } from "node:fs";
writeFileSync(new URL("../dist/cjs/package.json", import.meta.url), JSON.stringify({ type: "commonjs" }) + "\n");
