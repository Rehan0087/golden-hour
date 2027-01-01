import Fastify, { LogController, type FastifyError, type FastifyInstance } from 'fastify';
import { markInterruptedActions } from './actions/actionSender.ts';
import { CaseManager } from './cases/caseManager.ts';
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
import { createFirstLogins } from './portal/accounts.ts';
import { addPortalRoutes } from './portal/portalRoutes.ts';
import { addWebsite } from './portal/website.ts';
import { Reader } from './reading/reader.ts';
import { CityClock } from './runs/cityClock.ts';
import { simulatorSource } from './runs/runIdentity.ts';
import { Answerer } from './writing/answerer.ts';
import { Worker } from './worker/worker.ts';

const CATCH_UP_MS = 30_000;
const TICK_MS = 2_000;

/** Builds and starts everything except the network listener. Closing the app stops it all. */
export async function createService(config: Config, llmProvider = defaultProvider(config)): Promise<FastifyInstance> {
  const app = Fastify({ logger: loggerOptions, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 2 * 1024 * 1024, trustProxy: config.isProduction });
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error(error, 'request failed');
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on our side. Try again.' : error.message });
  });
  const source = simulatorSource(config.cityUrl, config.cityKey);
  const db = openDatabase(config.databaseUrl);
  db.on('error', (error) => app.log.error(error, 'database connection lost'));
  await migrate(db);
  await releaseLeases(db, source);
  await markInterruptedActions(db, source);
  await createFirstLogins(db, config.firstLogins);

  const city = new CityClient(config.cityUrl, config.cityKey);
  const llm = new Llm(db, llmProvider, config.llmModels);
  if (!llm.isAvailable) app.log.warn('OPENAI_API_KEY is not set: reading with basic rules only');
  const library = await loadPreparedRules();
  const investigator = new Investigator(db, city, library);
  const cases = new CaseManager({ db, city, source, clock: new CityClock(db, city), investigator, answerer: new Answerer(db, city, llm), llm, log: app.log });
  const worker = new Worker({ db, city, reader: new Reader(llm), investigator, cases }, source, app.log);

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { status: 'ok' };
  });
  addEventRoute(app, { db, source, cityKey: config.cityKey, onNewEvent: () => worker.wake(), onGap: () => recover() });

  await addPortalRoutes(app, { db, library, isSecure: config.isProduction });
  await addWebsite(app);

  let hasLibrary = false;
  let loadingLibrary: Promise<void> | undefined;
  let catchingUp: Promise<void> | undefined;
  const recover = () => {
    if (!hasLibrary) void (loadingLibrary ??= loadLibrary(db, city, app.log).then(() => { hasLibrary = true; })
      .catch((error) => app.log.warn({ error: error.message }, 'could not load the bank documents yet'))
      .finally(() => { loadingLibrary = undefined; }));
    catchingUp ??= catchUp(db, city, source, app.log)
      .then((recovered) => { if (recovered) worker.wake(); })
      .catch((error) => app.log.error(error, 'catching up failed'))
      .finally(() => { catchingUp = undefined; });
  };
  const timer = setInterval(recover, CATCH_UP_MS);
  let ticking: Promise<void> | undefined;
  const ticker = setInterval(() => {
    ticking ??= cases.tick().catch((error) => app.log.warn({ error: error.message }, 'tick failed')).finally(() => { ticking = undefined; });
  }, TICK_MS);
  worker.start();
  recover();

  app.addHook('onClose', async () => {
    clearInterval(timer);
    clearInterval(ticker);
    await Promise.all([catchingUp, loadingLibrary]);
    await ticking;
    await worker.stop();
    await cases.stop();
    await db.end();
  });
  return app;
}

function defaultProvider(config: Config): LlmProvider | null {
  return config.llmKey ? new OpenAiProvider(config.llmKey) : null;
}
