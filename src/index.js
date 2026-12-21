import { loadConfig } from './config.js';
import { HotelController } from './controller.js';
import { startDashboardServer } from './dashboard.js';

async function main() {
  const config = loadConfig();
  if (!config.apiKey || config.apiKey === 'hotel_replace_with_your_key') {
    console.error('ERROR: HOTEL_API_KEY is missing. Copy .env.example to .env and set your key.');
    process.exit(1);
  }

  const controller = new HotelController(config);
  let server = null;

  if (config.dashboardEnabled) {
    try {
      server = await startDashboardServer(controller, config.dashboardPort);
      console.log(`[dashboard] Live ops console available at http://127.0.0.1:${config.dashboardPort}`);
    } catch (err) {
      console.warn(`[dashboard] Failed to bind port ${config.dashboardPort}: ${err.message} (continuing without dashboard)`);
    }
  }

  const shutdown = (signal) => {
    console.log(`\n[shutdown] Received ${signal}, persisting state and exiting...`);
    controller.stop();
    if (server) server.close();
    setTimeout(() => process.exit(0), 150);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await controller.run();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
