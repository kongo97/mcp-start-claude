// Carica .env (se presente) prima di leggere qualsiasi variabile. Per design
// dotenv NON sovrascrive le variabili già definite: argomenti CLI ed env
// passati esplicitamente continuano ad avere la precedenza.
import "dotenv/config";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { launchClaudeCode } from "./launcher.js";

const PORT = Number(process.env.PORT ?? 3939);
const HOST = process.env.HOST ?? "127.0.0.1";

/**
 * Radice di accesso OBBLIGATORIA: il tool potrà aprire solo cartelle al suo
 * interno. Si fornisce come argomento CLI (`node dist/index.js <BASE_DIR>`) o
 * via variabile BASE_DIR. Senza una radice valida il server non parte.
 */
function resolveBaseDir(): string {
  const raw = process.argv[2] ?? process.env.BASE_DIR;
  if (!raw) {
    console.error(
      "Errore: radice di accesso non specificata.\n" +
        "Uso: node dist/index.js <BASE_DIR>   (oppure variabile d'ambiente BASE_DIR)\n" +
        "Esempio: npm start -- /home/ubuntu/projects",
    );
    process.exit(1);
  }
  const resolved = resolve(raw);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    console.error(
      `Errore: la radice di accesso non esiste o non è una directory: ${resolved}`,
    );
    process.exit(1);
  }
  return realpathSync(resolved);
}

const BASE_DIR = resolveBaseDir();

/** Crea un'istanza del server MCP con il tool registrato. */
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "mcp-start-claude",
    version: "0.1.0",
  });

  server.registerTool(
    "start_claude_code",
    {
      title: "Avvia Claude Code",
      description:
        "Apre una sessione interattiva di Claude Code in un nuovo terminale, " +
        "posizionato nella cartella di progetto indicata. Avvia la sessione con " +
        "Remote Control abilitato (flag --remote-control).",
      inputSchema: {
        projectPath: z
          .string()
          .describe(
            "Cartella di progetto in cui avviare Claude Code. Deve trovarsi " +
              "DENTRO la radice di accesso del server (assoluto al suo interno " +
              "oppure relativo ad essa); percorsi esterni vengono rifiutati.",
          ),
        prompt: z
          .string()
          .optional()
          .describe("Prompt iniziale opzionale con cui avviare la sessione."),
      },
    },
    async ({ projectPath, prompt }) => {
      try {
        const res = launchClaudeCode({ projectPath, prompt, baseDir: BASE_DIR });
        return {
          content: [
            {
              type: "text" as const,
              text:
                `✅ Claude Code avviato in "${res.resolvedPath}" ` +
                `(terminale: ${res.terminal}, PID ${res.pid}).`,
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `❌ Avvio fallito: ${(err as Error).message}`,
            },
          ],
        };
      }
    },
  );

  return server;
}

const app = express();

// Una connessione SSE = un sessionId = un transport. Le POST in arrivo su
// /messages vengono instradate al transport giusto tramite ?sessionId=...
const transports = new Map<string, SSEServerTransport>();

app.get("/sse", async (_req, res) => {
  const transport = new SSEServerTransport("/messages", res);
  transports.set(transport.sessionId, transport);
  res.on("close", () => transports.delete(transport.sessionId));

  const server = createMcpServer();
  await server.connect(transport);
});

app.post("/messages", async (req, res) => {
  const sessionId = req.query.sessionId as string | undefined;
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) {
    res.status(400).send("Nessuna sessione SSE attiva per questo sessionId.");
    return;
  }
  await transport.handlePostMessage(req, res);
});

// Trasporto Streamable HTTP (standard MCP attuale) in modalità stateless: ogni
// POST è autosufficiente. È la prima scelta di client come `mcp-remote` e dei
// connettori nativi, ed evita il client SSE di fallback (che ha bug noti).
app.post("/mcp", express.json(), async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// In modalità stateless non c'è uno stream server→client persistente: il client
// non deve aprire GET/DELETE su /mcp. Rispondiamo 405 (anziché 404) per
// segnalarlo in modo conforme allo spec ed evitare retry rumorosi.
const methodNotAllowed = (_req: express.Request, res: express.Response) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method Not Allowed" },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.get("/health", (_req, res) => {
  res.json({ ok: true, sessions: transports.size });
});

app.listen(PORT, HOST, () => {
  console.log(`mcp-start-claude in ascolto su http://${HOST}:${PORT}/sse`);
  console.log(`Radice di accesso consentita: ${BASE_DIR}`);
});
