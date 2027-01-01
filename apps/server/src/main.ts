import { loadConfig } from './config/config.ts';
import { createService } from './service.ts';

const config = loadConfig();
const service = await createService(config);
await service.listen({ host: '0.0.0.0', port: config.port });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void service.close().then(() => process.exit(0)));
}
