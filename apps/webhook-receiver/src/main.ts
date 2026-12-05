import { z } from 'zod';
import { loadEnv, port } from '@tracepulse/configuration';
import { createLogger } from '@tracepulse/shared';
import { buildReceiver } from './app.js';

const env = loadEnv(
  z.object({
    HOST: z.string().default('0.0.0.0'),
    PORT: port(4900),
    RECEIPTS_FILE: z.string().optional(),
  }),
);
const logger = createLogger({ service: 'webhook-receiver' });
const app = buildReceiver({ ...(env.RECEIPTS_FILE && { receiptsFile: env.RECEIPTS_FILE }) });

app
  .listen({ port: env.PORT, host: env.HOST })
  .then(() => logger.info({ port: env.PORT }, 'webhook receiver listening'))
  .catch((error: unknown) => {
    logger.fatal({ err: error }, 'failed to start');
    process.exit(1);
  });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void app.close().finally(() => process.exit(0)));
}
