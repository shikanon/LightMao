import { randomUUID } from 'node:crypto';
import type { AssistantMessage } from '@earendil-works/pi-ai';

type Rebinding = (id: string, originalId: string, name: string) => void;

/** Bind once per run, at Pi's assistant message_end, before tool dispatch.
 * Seed only from this run's receipts. Never renumber a saved transcript. */
export function createToolCallIdentity(options: {
  priorIds?: Iterable<string>;
  /** Keep the host's existing duplicate side-effect veto on the new ID. */
  onDuplicate?: Rebinding;
  /** Optional local trace. No provider metadata is added to the next request. */
  onRebind?: Rebinding;
} = {}): (message: AssistantMessage) => void {
  const calls = new Set<string>();
  const items = new Set<string>();
  const guarded = new Set<string>();
  const bound = new WeakSet<AssistantMessage>();
  for (const id of options.priorIds ?? []) {
    const [call, item] = id.split('|', 2);
    if (call.trim()) {
      calls.add(call);
      guarded.add(id);
    }
    if (item) items.add(item);
  }

  return message => {
    if (bound.has(message) || message.stopReason === 'aborted' || message.stopReason === 'error') return;
    bound.add(message);
    message.content = message.content.map(part => {
      if (part.type !== 'toolCall') return part;
      // Pi stores Responses IDs as call|item. Only the call part comes back
      // on function_call_output. Repeated item IDs must not be replayed either.
      const original = typeof part.id === 'string' ? part.id : '';
      const [call, item] = original.split('|', 2);
      let next = call;
      while (!next.trim() || calls.has(next)) next = 'call_lm_' + randomUUID().replaceAll('-', '');
      calls.add(next);
      // Keep genuinely distinct provider item IDs. Omit an already used
      // optional item ID rather than inventing a provider-owned reasoning link.
      const id = item && items.has(item) ? next : next + original.slice(call.length);
      if (item) items.add(item);

      // Pi emits a failed receipt for length cutoffs without running the tool.
      // Reserve its ID while leaving a corrected reissue eligible for dispatch.
      if (message.stopReason !== 'length') {
        if (guarded.has(original)) options.onDuplicate?.(id, original, part.name);
        if (call.trim()) guarded.add(original);
        guarded.add(id);
      }
      if (id === original) return part;
      options.onRebind?.(id, original, part.name);
      return { ...part, id };
    });
  };
}
