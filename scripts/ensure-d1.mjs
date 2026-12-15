// Makes sure the D1 database exists and writes its ID into wrangler.toml for
// this deploy only. Keeps the account's database ID out of the repo.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const NAME = "os-aid-guardian";
const wrangler = (...args) => execFileSync("npx", ["wrangler", ...args], { encoding: "utf8" });

let db = JSON.parse(wrangler("d1", "list", "--json")).find((d) => d.name === NAME);
if (!db) {
  console.log(`Creating D1 database ${NAME}`);
  wrangler("d1", "create", NAME);
  db = JSON.parse(wrangler("d1", "list", "--json")).find((d) => d.name === NAME);
}
if (!db?.uuid) throw new Error("Could not find the D1 database after creating it");

const toml = readFileSync("wrangler.toml", "utf8");
const updated = toml.replace(/database_id = "[^"]*"/, `database_id = "${db.uuid}"`);
if (updated === toml && !toml.includes(db.uuid)) throw new Error("database_id line not found in wrangler.toml");
writeFileSync("wrangler.toml", updated);
console.log(`Using D1 database ${NAME}`);
