import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { ensureDemoData } from './db/demo.js';
import { startJobs } from './jobs.js';
import { startListener, stopListener } from './lib/events.js';

await startListener();
const stopJobs = startJobs();
if (config.demoData) {
  // Keeps a long-running demo usable: there are always sessions to book.
  await ensureDemoData();
  setInterval(() => void ensureDemoData().catch(console.error), 6 * 3_600_000).unref();
}
const server = createApp().listen(config.port, () => console.log(`API listening on :${config.port}`));

async function shutdown() {
  stopJobs();
  server.close();
  server.closeAllConnections(); // open event streams would otherwise block exit
  await stopListener();
  await pool.end();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
