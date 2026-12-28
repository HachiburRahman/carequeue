import type { RequestHandler } from 'express';
import { many, pool } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { bus, type DomainEvent } from '../../lib/events.js';
import type { Actor } from '../../lib/route.js';
import { COOKIE, findActor } from '../auth/session.js';

export function isRelevant(actor: Actor, event: DomainEvent, mySessions: Set<string>) {
  if (actor.role === 'PATIENT')
    return (
      event.type === 'schedule' ||
      event.patientId === actor.patientId ||
      (event.type === 'queue' && mySessions.has(event.sessionId ?? ''))
    );
  return actor.branchId === null || event.branchId === undefined || event.branchId === actor.branchId;
}

const loadSessions = async (actor: Actor) =>
  new Set(
    actor.patientId
      ? (
          await many(pool, 'SELECT session_id FROM appointments WHERE patient_id = $1', [actor.patientId])
        ).map((r) => r.session_id as string)
      : [],
  );

/** Server-Sent Events: pushes "something of this type changed"; the client refetches. */
export const events: RequestHandler = async (req, res) => {
  const actor = req.actor;
  if (!actor) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in.');
  let mySessions = await loadSessions(actor);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const onEvent = async (event: DomainEvent) => {
    if (actor.patientId && event.patientId === actor.patientId) mySessions = await loadSessions(actor);
    if (isRelevant(actor, event, mySessions)) res.write(`data: ${JSON.stringify({ type: event.type })}\n\n`);
  };
  const listen = (event: DomainEvent) => void onEvent(event).catch(() => res.end());
  bus.on('event', listen);

  // Keeps proxies from closing the stream, and drops it once the session is revoked.
  const heartbeat = setInterval(() => {
    void findActor(req.cookies[COOKIE])
      .then((still) => (still ? res.write(': ping\n\n') : res.end()))
      .catch(() => res.end());
  }, 25_000);

  res.on('close', () => {
    clearInterval(heartbeat);
    bus.off('event', listen);
  });
};
