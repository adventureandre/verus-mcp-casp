import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pg from "pg";
import { searchChunks } from "./search.mjs";

const { Pool } = pg;

const server = new McpServer({
  name: "verus-mcp-casp",
  version: "1.0.0",
});

const DATABASE_URL = process.env.DATABASE_URL;
const CHUNKS_TABLE = process.env.VERUS_CHUNKS_TABLE || "ia_chunks";
const DOCS_TABLE = process.env.VERUS_DOCS_TABLE || "ia_documentos";
const MAX_ROWS = 50;

if (!DATABASE_URL) {
  console.error("[verus-mcp-casp] DATABASE_URL não definida");
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });

function jsonTxt(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function safeIdent(name) {
  return String(name).replace(/[^a-zA-Z0-9_]/g, "");
}

// ========================================
// Tool: searchChunksByText
// ========================================
server.tool(
  "searchChunksByText",
  "Busca chunks de normas em ia_chunks por relevância. Passe a pergunta ou os termos em linguagem natural (português) — NÃO precisa ser a substring exata. Usa full-text em português e, se necessário, casa por termos individuais. Retorna até `limit` chunks ordenados por relevância, cada um com `score`; o campo `strategy` indica como o match foi feito (fts | all-terms | any-term | ilike).",
  {
    text: z.string().min(2).describe("Pergunta ou termos em linguagem natural (PT). Não precisa ser substring exata."),
    limit: z.number().int().positive().max(MAX_ROWS).optional().default(10),
    column: z.string().optional().default("conteudo")
      .describe("Coluna de texto onde buscar (default: conteudo). Ajuste se o schema usar outro nome — ver describeSchema."),
  },
  async ({ text, limit, column }) => {
    try {
      const col = safeIdent(column);
      const { strategy, rows } = await searchChunks(pool, CHUNKS_TABLE, col, text, limit);
      return jsonTxt({ success: true, strategy, total: rows.length, chunks: rows });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Tool: getDocument
// ========================================
server.tool(
  "getDocument",
  "Retorna o documento/norma completo de ia_documentos pelo id.",
  {
    id: z.union([z.string(), z.number()])
      .describe("Id do documento (uuid ou inteiro, depende do schema)"),
  },
  async ({ id }) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM ${DOCS_TABLE} WHERE id = $1 LIMIT 1`,
        [id]
      );
      if (rows.length === 0) {
        return jsonTxt({ success: false, error: `Documento '${id}' não encontrado` });
      }
      return jsonTxt({ success: true, document: rows[0] });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Tool: getChunksByDocument
// ========================================
server.tool(
  "getChunksByDocument",
  "Retorna todos os chunks pertencentes a um documento específico de ia_documentos. Use após getDocument quando a IA precisa do corpo completo dividido em chunks.",
  {
    documentId: z.union([z.string(), z.number()]),
    foreignKey: z.string().optional().default("documento_id")
      .describe("Nome da coluna FK em ia_chunks (default: documento_id). Confira via describeSchema."),
    limit: z.number().int().positive().max(500).optional().default(200),
  },
  async ({ documentId, foreignKey, limit }) => {
    try {
      const fk = safeIdent(foreignKey);
      const { rows } = await pool.query(
        `SELECT * FROM ${CHUNKS_TABLE} WHERE ${fk} = $1 ORDER BY 1 LIMIT $2`,
        [documentId, limit]
      );
      return jsonTxt({ success: true, total: rows.length, chunks: rows });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Tool: listDocuments
// ========================================
server.tool(
  "listDocuments",
  "Lista documentos de ia_documentos paginados. Útil pra visão geral do acervo de normas.",
  {
    page: z.number().int().positive().optional().default(1),
    limit: z.number().int().positive().max(100).optional().default(20),
  },
  async ({ page, limit }) => {
    try {
      const offset = (page - 1) * limit;
      const { rows } = await pool.query(
        `SELECT * FROM ${DOCS_TABLE} ORDER BY 1 LIMIT $1 OFFSET $2`,
        [limit, offset]
      );
      const { rows: countRows } = await pool.query(
        `SELECT COUNT(*)::int AS total FROM ${DOCS_TABLE}`
      );
      return jsonTxt({ success: true, page, limit, total: countRows[0].total, documents: rows });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Tool: describeSchema
// ========================================
server.tool(
  "describeSchema",
  "Inspeciona colunas de uma tabela do db_verus. Sem argumento, descreve ia_chunks e ia_documentos. Use quando outras tools retornarem erro de coluna inexistente.",
  {
    table: z.string().optional(),
  },
  async ({ table }) => {
    try {
      const targets = table ? [table] : [CHUNKS_TABLE, DOCS_TABLE];
      const out = {};
      for (const t of targets) {
        const safe = safeIdent(t);
        const { rows } = await pool.query(
          `SELECT column_name, data_type, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_name = $1
           ORDER BY ordinal_position`,
          [safe]
        );
        out[safe] = rows;
      }
      return jsonTxt({ success: true, schema: out });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Tool: runSelect
// ========================================
server.tool(
  "runSelect",
  "Executa SELECT arbitrário no db_verus (somente leitura). Apenas comandos que começam com SELECT são permitidos; resultado limitado a 50 linhas.",
  {
    sql: z.string().describe("Query SQL — DEVE iniciar com SELECT"),
  },
  async ({ sql }) => {
    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();
    if (!upper.startsWith("SELECT") && !upper.startsWith("WITH")) {
      return jsonTxt({ success: false, error: "Apenas SELECT/WITH são permitidos" });
    }
    const blocked = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY)\b/i;
    if (blocked.test(trimmed)) {
      return jsonTxt({ success: false, error: "Comando contém keyword bloqueada" });
    }
    try {
      const limited = /LIMIT\s+\d+/i.test(trimmed)
        ? trimmed
        : `${trimmed.replace(/;\s*$/, "")} LIMIT ${MAX_ROWS}`;
      const { rows } = await pool.query(limited);
      return jsonTxt({ success: true, total: rows.length, data: rows });
    } catch (error) {
      return jsonTxt({ success: false, error: error.message });
    }
  }
);

// ========================================
// Start
// ========================================
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("verus-mcp-casp rodando via STDIO...");

const shutdown = async () => {
  try { await pool.end(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
