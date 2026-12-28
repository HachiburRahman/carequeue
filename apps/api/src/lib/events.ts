import { EventEmitter } from 'node:events';
import pg from 'pg';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';

/** Says *what changed*, never the data itself: clients refetch through the authorised API. */
export type DomainEvent = {
  type: 'queue' | 'schedule' | 'lab' | 'billing' | 'notification';
  branchId?: number;
  sessionId?: string;
  patientId?: string;
};

export const bus = new EventEmitter().setMaxListeners(0);

/** Postgres delivers NOTIFY only if the surrounding transaction commits. */
export async function publish(db: Db, event: DomainEvent) {
  await db.query(`SELECT pg_notify('domain_events', $1)`, [JSON.stringify(event)]);
}

let listener: pg.Client | undefined;
let stopped = false;

/** One LISTEN connection per API instance, so events reach users on every instance. */
export async function startListener() {
  stopped = false;
  const client = new pg.Client({ connectionString: config.databaseUrl });
  const reconnect = () => {
    if (listener !== client || stopped) return;
    listener = undefined;
    setTimeout(() => void startListener().catch(() => {}), 2000).unref();
  };
  client.on('error', reconnect);
  client.on('end', reconnect);
  client.on('notification', (n) => n.payload && bus.emit('event', JSON.parse(n.payload) as DomainEvent));
  listener = client;
  try {
    await client.connect();
    await client.query('LISTEN domain_events');
  } catch (err) {
    reconnect();
    throw err;
  }
}

export async function stopListener() {
  stopped = true;
  await listener?.end();
  listener = undefined;
}
