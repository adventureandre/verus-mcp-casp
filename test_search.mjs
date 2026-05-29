// Teste de integração da busca. Rodar onde o db_verus é alcançável:
//   node --env-file=.env test_search.mjs
// Valida que consultas em linguagem natural que antes davam total:0 agora retornam chunks.

import pg from "pg";
import { searchChunks } from "./search.mjs";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const TABLE = process.env.VERUS_CHUNKS_TABLE || "ia_chunks";

const QUERIES = [
  "regime de competência no setor público",
  "O que é o regime de competência segundo o MCASP?",
  "restos a pagar processados",
  "PCASP",
  "competencia", // sem acento — checa tolerância
];

let failures = 0;
for (const q of QUERIES) {
  try {
    const { strategy, rows } = await searchChunks(pool, TABLE, "conteudo", q, 5);
    const ok = rows.length > 0;
    if (!ok) failures++;
    console.log(`${ok ? "✓" : "✗"} [${strategy}] total=${rows.length}  «${q}»`);
    if (rows[0]) console.log(`    id=${rows[0].id} score=${rows[0].score ?? "-"}`);
  } catch (e) {
    failures++;
    console.log(`✗ ERRO «${q}»: ${e.message}`);
  }
}

await pool.end();
console.log(failures === 0 ? "\nTODOS OK" : `\n${failures} FALHA(S)`);
process.exit(failures === 0 ? 0 : 1);
