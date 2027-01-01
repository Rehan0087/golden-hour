import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

const BUILT_PAGES = fileURLToPath(new URL('../../../web/dist', import.meta.url));

/** Serves the built web pages. Any address that isn't a file or an API path opens the app, which has its own pages. */
export async function addWebsite(app: FastifyInstance): Promise<void> {
  if (!existsSync(BUILT_PAGES)) return app.log.warn('The web pages are not built. Run: npm run build');
  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY').header('Referrer-Policy', 'same-origin')
      .header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'");
  });
  await app.register(fastifyStatic, { root: BUILT_PAGES });
  app.setNotFoundHandler((request, reply) => {
    const isPage = request.method === 'GET' && !/^\/(api|events)\b/.test(request.url);
    return isPage ? reply.sendFile('index.html') : reply.code(404).send({ error: 'Not found' });
  });
}
