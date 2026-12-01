import dotenv from 'dotenv';
dotenv.config();

import app from './app';
import { runTtlCleanupJob } from './utils/ttlLifecycle';
import { ensureSchemaSynced } from './utils/ensureSchema';

const PORT = process.env.PORT || 3000;

async function startServer() {
  await ensureSchemaSynced();

  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);

    // Run initial TTL cleanup
    runTtlCleanupJob().catch(console.error);

    // Background automated lifecycle manager runs every 60 seconds
    setInterval(() => {
      runTtlCleanupJob().catch(console.error);
    }, 60 * 1000);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

