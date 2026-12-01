import dotenv from 'dotenv';
dotenv.config();

import app from './app';
import { runTtlCleanupJob } from './utils/ttlLifecycle';

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);

  // Run initial TTL cleanup
  runTtlCleanupJob().catch(console.error);

  // Background automated lifecycle manager runs every 60 seconds
  setInterval(() => {
    runTtlCleanupJob().catch(console.error);
  }, 60 * 1000);
});

