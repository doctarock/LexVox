// Pins each plugin's entry file by SHA-256 in plugins/.runtime/plugin-trust.json.
// Run it after reviewing a plugin change; Speck refuses a plugin whose entry
// file does not match. (Genesis pins the entry file, not the files it imports.)
import { createHash } from "node:crypto";
import fs from "node:fs";

const target = "plugins/.runtime/plugin-trust.json";
const trust = JSON.parse(fs.readFileSync(target, "utf8"));
trust.allowlist = Object.fromEntries(fs.readdirSync("plugins", { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  .map((entry) => [entry.name, `plugins/${entry.name}/${entry.name}-plugin.js`])
  .filter(([, file]) => fs.existsSync(file))
  .map(([id, file]) => [id, { hashes: [createHash("sha256").update(fs.readFileSync(file)).digest("hex")] }]));
fs.writeFileSync(target, `${JSON.stringify(trust, null, 1)}\n`);
console.log(`Pinned ${Object.keys(trust.allowlist).join(", ")}`);
