import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [input, retrievedOn] = process.argv.slice(2);
assert(input && /^\d{4}-\d{2}-\d{2}$/u.test(retrievedOn ?? ""),
  "Usage: node build-catalog.mjs <IBGE API JSON file> <YYYY-MM-DD>");
const bytes = readFileSync(input);
const rows = JSON.parse(bytes).map((row) => {
  const regionUf = row["regiao-imediata"]?.["regiao-intermediaria"]?.UF;
  const microUf = row.microrregiao?.mesorregiao?.UF;
  const uf = regionUf ?? microUf;
  const code = String(row.id);
  assert(/^\d{7}$/u.test(code) && typeof row.nome === "string" && row.nome.trim());
  assert(uf && code.startsWith(String(uf.id)) && /^[A-Z]{2}$/u.test(uf.sigla));
  if (regionUf && microUf) assert.equal(regionUf.sigla, microUf.sigla);
  return [code, row.nome.normalize("NFC"), uf.sigla];
}).sort(([a], [b]) => a.localeCompare(b));

assert.equal(rows.length, 5571, "Review territorial changes before updating the snapshot");
assert.equal(new Set(rows.map(([code]) => code)).size, rows.length);
assert.equal(new Set(rows.map(([, , uf]) => uf)).size, 27);
assert.deepEqual(rows.find(([code]) => code === "5101837"), ["5101837", "Boa Esperança do Norte", "MT"]);

const metadata = {
  source: "https://servicodados.ibge.gov.br/api/v1/localidades/municipios",
  version: "localidades-v1@" + retrievedOn,
  retrievedOn,
  sourceSha256: createHash("sha256").update(bytes).digest("hex"),
  columns: ["code", "name", "uf"],
};
const header = JSON.stringify(metadata, null, 2).slice(0, -2);
const records = rows.map((row) => "    " + JSON.stringify(row)).join(",\n");
writeFileSync(new URL("./municipalities.json", import.meta.url),
  header + ',\n  "municipalities": [\n' + records + "\n  ]\n}\n", { flag: "wx" });
