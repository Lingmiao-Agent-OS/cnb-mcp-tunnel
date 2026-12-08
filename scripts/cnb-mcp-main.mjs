import { serve } from './cnb-mcp-proxy.mjs';

try {
  await serve();
} catch {
  console.error('CNB MCP proxy stopped. Check CLI availability, workspace storage, and stdio configuration.');
  process.exitCode = 1;
}
