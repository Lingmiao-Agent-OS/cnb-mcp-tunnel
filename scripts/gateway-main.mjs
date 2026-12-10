import { createGateway } from './gateway.mjs';

try {
  const gateway = await createGateway({
    root: process.env.GATEWAY_DATA_DIR || '/gateway-data',
    keyHex: process.env.GATEWAY_MASTER_KEY,
    adminToken: process.env.GATEWAY_ADMIN_TOKEN,
    adminPassword: process.env.GATEWAY_ADMIN_PASSWORD,
    publicUrl: process.env.GATEWAY_PUBLIC_MCP_URL,
  });
  gateway.server.listen(Number(process.env.GATEWAY_PORT || '8082'), process.env.GATEWAY_HOST || '0.0.0.0');
  gateway.server.on('error', () => { console.error('Gateway listener failed'); process.exitCode = 1; void gateway.close(); });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try { await gateway.close(); }
    catch { console.error('Gateway shutdown incomplete'); process.exitCode = 1; }
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch {
  console.error('Gateway initialization failed; check persistent volume, configuration and encryption key.');
  process.exitCode = 1;
}
