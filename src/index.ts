import express from 'express';
import { authConfig, config } from './config.js';
import { log } from './logger.js';
import { ensureBucket, recoverStuckJobs } from './supabase.js';
import { handleRpc } from './mcp/server.js';
import { SERVER_INFO, createHttpHandler } from './mcp/rpc.js';
import { TOOLS } from './mcp/tools.js';
import { policiesWithoutTool, toolsWithoutPolicy } from './mcp/policy.js';

const app = express();
app.use(express.json({ limit: '2mb' }));

// version arată ce build e live, fără token: așa vezi dintr-un browser dacă s-a făcut redeploy.
app.get('/health', (_req, res) => res.json({ ok: true, service: 'mcp-video-editing', version: SERVER_INFO.version }));

// Autorizarea (CRON_SECRET și MCP_TOKENS), statusurile HTTP și JSON-RPC sunt în
// mcp/auth.ts și mcp/rpc.ts, testate fără Express. Aici e doar adaptorul.
const handleHttp = createHttpHandler({ auth: authConfig, rpc: handleRpc });

// Endpoint MCP JSON-RPC (Streamable HTTP fără stream: POST cu un mesaj JSON-RPC,
// răspuns JSON; GET și DELETE primesc 405).
app.all('/api/mcp', async (req, res) => {
  try {
    const out = await handleHttp({
      method: req.method,
      authorization: req.header('authorization'),
      body: req.body,
    });
    for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
    if (out.body === undefined) {
      res.status(out.status).end();
      return;
    }
    res.status(out.status).json(out.body);
  } catch (e) {
    log.error('mcp route failed', String(e));
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    }
  }
});

// Body care nu e JSON valid sau e prea mare: răspuns JSON-RPC, nu pagina HTML a Express.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: unknown } | null)?.status;
  const code = typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
  const error =
    code === 400
      ? { code: -32700, message: 'Parse error' }
      : code < 500
        ? { code: -32600, message: 'Invalid Request' }
        : { code: -32603, message: 'Internal error' };
  res.status(code).json({ jsonrpc: '2.0', id: null, error });
});

async function main() {
  // Nume și permisiuni, niciodată valori: se vede din log cine are acces la ce.
  for (const warning of authConfig.warnings) log.warn('[auth]', warning);
  log.info(
    '[auth]',
    authConfig.anonymous
      ? 'fără token, acces deschis'
      : authConfig.tokens.map((entry) => `${entry.name}=${entry.scopes ? entry.scopes.join('+') : '*'}`).join(' '),
  );
  const mismatched = [...toolsWithoutPolicy(TOOLS), ...policiesWithoutTool(TOOLS)];
  if (mismatched.length > 0) {
    log.error('tools.ts și TOOL_POLICY nu au aceleași nume; nelistate:', mismatched.join(', '));
  }

  await ensureBucket();
  await recoverStuckJobs();
  app.listen(config.PORT, () => log.info(`mcp-video-editing ${SERVER_INFO.version} on :${config.PORT}`));
}

main().catch((e) => { log.error('boot failed', String(e)); process.exit(1); });
