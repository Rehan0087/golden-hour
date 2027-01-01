import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { Investigator } from './cases/investigator.ts';
import { CityClient } from './city/cityClient.ts';
import type { Config } from './config/config.ts';
import { openDatabase } from './db/database.ts';
import { migrate } from './db/migrate.ts';
import { catchUp } from './events/catchUp.ts';
import { loadLibrary, loadPreparedRules } from './documents/library.ts';
import { addEventRoute } from './events/eventRoute.ts';
import { releaseLeases } from './events/eventStore.ts';
import { OpenAiProvider } from './llm/openaiProvider.ts';
import { Llm } from './llm/llm.ts';
import type { LlmProvider } from './llm/provider.ts';
import { loggerOptions } from './logging/logger.ts';
import { Reader } from './reading/reader.ts';
import { Worker } from './worker/worker.ts';

const CATCH_UP_MS = 30_000;

/** Builds and starts everything except the network listener. Closing the app stops it all. */
export async function createService(config: Config, llmProvider = defaultProvider(config)): Promise<FastifyInstance> {
  const app = Fastify({ logger: loggerOptions, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 2 * 1024 * 1024 });
  const db = openDatabase(config.databaseUrl);
  db.on('error', (error) => app.log.error(error, 'database connection lost'));
  await migrate(db);
  await releaseLeases(db);

  const city = new CityClient(config.cityUrl, config.cityKey);
  const llm = new Llm(db, llmProvider, config.llmModels);
  if (!llm.isAvailable) app.log.warn('OPENAI_API_KEY is not set: reading with basic rules only');
  const worker = new Worker({ db, city, reader: new Reader(llm), investigator: new Investigator(db, city, await loadPreparedRules()) }, app.log);

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { status: 'ok' };
  });
  addEventRoute(app, { db, cityUrl: config.cityUrl, cityKey: config.cityKey, onNewEvent: () => worker.wake() });

  let catchingUp: Promise<void> | undefined;
  const recover = () => {
    catchingUp ??= catchUp(db, city, config.cityUrl, app.log)
      .then((recovered) => { if (recovered) worker.wake(); })
      .catch((error) => app.log.error(error, 'catching up failed'))
      .finally(() => { catchingUp = undefined; });
  };
  const timer = setInterval(recover, CATCH_UP_MS);
  const loadingLibrary = loadLibrary(db, city, app.log)
    .catch((error) => app.log.error(error, 'could not load the bank documents; the next start tries again'));
  worker.start();
  recover();

  app.addHook('onClose', async () => {
    clearInterval(timer);
    await Promise.all([catchingUp, loadingLibrary]);
    await worker.stop();
    await db.end();
  });
  return app;
}

function defaultProvider(config: Config): LlmProvider | null {
  return config.llmKey ? new OpenAiProvider(config.llmKey) : null;
}
