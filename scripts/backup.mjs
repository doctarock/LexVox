// Copies the ledger and Speck's database together, checks the copy, and never
// overwrites an earlier backup. Safe while LexVox is running, though it is
// best done when nothing is being saved. Usage: npm run backup [-- folder]
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const LEDGER = "plugins/.runtime/data/lexvox/lexvox.json", DATABASE = "data/speck.sqlite";
if (!fs.existsSync(LEDGER) || !fs.existsSync(DATABASE)) { console.error("Nothing to back up yet: no campaign has been saved."); process.exit(1); }
const target = path.resolve(process.argv[2] ?? "backups", new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-"));
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.mkdirSync(target);
// Ledger first: each entry's Speck record is written before the entry is.
fs.copyFileSync(LEDGER, path.join(target, "lexvox.json"));
const source = new Database(DATABASE, { readonly: true });
await source.backup(path.join(target, "speck.sqlite"));
source.close();
if (fs.existsSync("data/sessions")) fs.cpSync("data/sessions", path.join(target, "sessions"), { recursive: true });

const ledger = JSON.parse(fs.readFileSync(path.join(target, "lexvox.json"), "utf8"));
const copy = new Database(path.join(target, "speck.sqlite"), { readonly: true });
const healthy = copy.pragma("integrity_check", { simple: true }) === "ok";
const missing = ledger.campaigns.filter((campaign) => !copy.prepare("SELECT 1 FROM workers WHERE id = ?").get(campaign.workerId));
copy.close();
if (!healthy || missing.length) { console.error(`The backup in ${target} is not usable. Run it again.`); process.exit(1); }
console.log(`Backed up ${ledger.campaigns.length} campaign(s) to ${target}`);
