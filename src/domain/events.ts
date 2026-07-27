import { EventEmitter } from 'node:events';

/**
 * In-process event bus. Every conversation mutation publishes here; the realtime
 * gateway, and later webhooks/analytics, subscribe. No service reads another's tables.
 *
 * Swap for Redis pub/sub when you run more than one API process — the call sites
 * don't change, only this file.
 */
export type DomainEvent = {
  conversationId: string;
  orgId: string;
  seq: number;
  type:
    | 'message.created'
    | 'message.delta'
    | 'conversation.created'
    | 'conversation.state_changed'
    | 'conversation.assigned'
    | 'typing';
  payload: Record<string, unknown>;
  at: number;
};

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publish(event: DomainEvent): void {
  bus.emit('event', event);
  bus.emit(`conv:${event.conversationId}`, event);
}

export function subscribeAll(fn: (e: DomainEvent) => void): () => void {
  bus.on('event', fn);
  return () => bus.off('event', fn);
}

export function subscribeConversation(id: string, fn: (e: DomainEvent) => void): () => void {
  const key = `conv:${id}`;
  bus.on(key, fn);
  return () => bus.off(key, fn);
}
