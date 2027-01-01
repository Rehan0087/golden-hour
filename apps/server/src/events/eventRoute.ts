import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.ts';
import type { SimulatorSource } from '../runs/runIdentity.ts';
import { hasMissingPrevious, saveEvent } from './eventStore.ts';
import { isCityEvent } from './types.ts';

interface Dependencies {
  db: Database;
  source: SimulatorSource;
  cityKey: string;
  onNewEvent: () => void;
  onGap?: () => void;
}

/** The one route Byte City calls. It saves the event and answers; the worker does the rest. */
export function addEventRoute(app: FastifyInstance, { db, source, cityKey, onNewEvent, onGap }: Dependencies): void {
  app.post('/events', async (request, reply) => {
    if (!sameSecret(request.headers.authorization, `Bearer ${cityKey}`)) return reply.code(401).send({ error: 'WRONG_KEY' });
    const event = request.body;
    if (!isCityEvent(event)) return reply.code(400).send({ error: 'INVALID_EVENT' });
    if (event.kind === 'CONNECTION_CHECK') return { ok: true };

    const isNew = await saveEvent(db, source, event);
    request.log.info({ runId: event.run_id, n: event.n, kind: event.kind, duplicate: !isNew }, 'event received');
    if (isNew) {
      onNewEvent();
      if (onGap && event.n > 1 && await hasMissingPrevious(db, source, event.run_id, event.n)) onGap();
    }
    return { ok: true };
  });
}

function sameSecret(given: string | undefined, expected: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(given ?? ''), hash(expected));
}
