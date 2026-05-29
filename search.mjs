// Busca de chunks em camadas, sem depender de extensão (unaccent/pg_trgm) nem de
// coluna/índice extra — funciona no schema atual do db_verus.
//
// Ordem das estratégias (cada nível só roda se o anterior vier vazio):
//   1. fts       — full-text português (built-in) via websearch_to_tsquery, rankeado por ts_rank
//   2. all-terms — todos os tokens presentes (AND de ILIKE)
//   3. any-term  — qualquer token (OR de ILIKE), rankeado por nº de tokens casados
//   4. ilike     — substring da frase inteira (comportamento legado, último recurso)
//
// O ILIKE cru sozinho falhava quando a IA passava uma frase natural que não existe
// literalmente no texto (ex: "regime de competência no setor público" → 0 linhas).
//
// Acento: como o db_verus pode não ter a extensão `unaccent`, a dobra de acento é
// feita com `translate()` (built-in), aplicada IGUAL no conteúdo e na busca — assim
// "competencia" (sem acento) casa "competência". Ver FOLD_FROM/FOLD_TO.
//
// Ruído: chunks de sumário/índice (com fileiras de pontos "....") nunca são resposta
// útil; são filtrados via regex POSIX nas camadas de match (exceto no legado).

const FOLD_FROM = "áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ";
const FOLD_TO = "aaaaaeeeeiiiiooooouuuucnAAAAAEEEEIIIIOOOOOUUUUCN";

// Envolve uma expressão SQL numa dobra de acento. `expr` pode ser coluna ou parâmetro.
function fold(expr) {
  return `translate(${expr}, '${FOLD_FROM}', '${FOLD_TO}')`;
}

// Exclui chunks que são claramente sumário/índice (8+ pontos seguidos = "dot leader").
function noiseFilter(col) {
  return `${col} !~ '[.]{8,}'`;
}

// Stopwords PT mínimas — só pra o fallback por token não casar em palavra-cola.
const PT_STOP = new Set([
  "a", "o", "as", "os", "de", "do", "da", "dos", "das", "e", "ou", "em",
  "no", "na", "nos", "nas", "um", "uma", "que", "para", "por", "com", "sem",
  "ao", "aos", "se", "sua", "seu", "the", "of", "and",
]);

export function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !PT_STOP.has(t));
}

// Retorna { strategy, rows }. `col` deve vir já sanitizado pelo chamador.
export async function searchChunks(pool, table, col, text, limit) {
  const foldedCol = fold(col);

  // 1) Full-text português, com dobra de acento nos dois lados.
  try {
    const { rows } = await pool.query(
      `SELECT *, ts_rank(to_tsvector('portuguese', coalesce(${foldedCol}, '')),
                         websearch_to_tsquery('portuguese', ${fold("$1")})) AS score
         FROM ${table}
        WHERE to_tsvector('portuguese', coalesce(${foldedCol}, ''))
              @@ websearch_to_tsquery('portuguese', ${fold("$1")})
          AND ${noiseFilter(col)}
        ORDER BY score DESC
        LIMIT $2`,
      [text, limit],
    );
    if (rows.length > 0) return { strategy: "fts", rows };
  } catch {
    // PG sem config 'portuguese'/versão antiga — segue pro fallback por token.
  }

  const tokens = tokenize(text);

  if (tokens.length > 0) {
    const likes = tokens.map((t) => `%${t}%`);
    // Cada token é comparado com dobra de acento dos dois lados.
    const cmp = (i) => `${foldedCol} ILIKE ${fold(`$${i + 1}`)}`;

    // 2) Todos os tokens presentes (AND).
    const whereAnd = tokens.map((_, i) => cmp(i)).join(" AND ");
    const and = await pool.query(
      `SELECT * FROM ${table}
        WHERE (${whereAnd}) AND ${noiseFilter(col)}
        ORDER BY 1 LIMIT $${tokens.length + 1}`,
      [...likes, limit],
    );
    if (and.rows.length > 0) return { strategy: "all-terms", rows: and.rows };

    // 3) Qualquer token (OR), rankeado por nº de tokens casados.
    const scoreExpr = tokens.map((_, i) => `(${cmp(i)})::int`).join(" + ");
    const whereOr = tokens.map((_, i) => cmp(i)).join(" OR ");
    const or = await pool.query(
      `SELECT *, (${scoreExpr}) AS score
         FROM ${table}
        WHERE (${whereOr}) AND ${noiseFilter(col)}
        ORDER BY score DESC
        LIMIT $${tokens.length + 1}`,
      [...likes, limit],
    );
    if (or.rows.length > 0) return { strategy: "any-term", rows: or.rows };
  }

  // 4) Último recurso: substring da frase inteira (legado, sem filtros).
  const { rows } = await pool.query(
    `SELECT * FROM ${table} WHERE ${col} ILIKE $1 ORDER BY 1 LIMIT $2`,
    [`%${text}%`, limit],
  );
  return { strategy: "ilike", rows };
}
