import type { Store } from '../../packages/shared/store.ts';
import { sourceIntegrationFocus, hasSourceIntegrationFocus, type SourceIntegrationState } from './subagent-source-integration-focus.ts';
import { preparationRecord } from './main-request-preparation.ts';

/** Evaluate original integration proofs; preparation never claims or merges. */
export function prepareMainSourceIntegration(input: {
  store: Pick<Store, 'get' | 'list' | 'db'>;
  blockers: string[];
  deliveries: readonly NonNullable<SourceIntegrationState['delivery']>[];
  state: (delivery: NonNullable<SourceIntegrationState['delivery']>) => SourceIntegrationState;
}) {
  const records = [];
  if (input.blockers.length) return { focus: undefined, records: [
    preparationRecord('integration', 'blocked', input.blockers, {}, 'integration'),
  ] };
  for (const delivery of input.deliveries) {
    const state = input.state(delivery);
    const focus = sourceIntegrationFocus(input.store, state);
    const claimed = focus && hasSourceIntegrationFocus(input.store, state.ownerId, focus);
    records.push(preparationRecord('integration', focus && !claimed ? 'ready' : 'absent',
      focus ? claimed ? ['claim-already-recorded'] : [] : [
        ...(!state.allowed ? ['workflow-guard-rejected'] : []),
        ...(!state.disposition?.receipt ? ['main-disposition-missing']
          : state.disposition.receipt.input.decision !== 'integrate_requested' ? ['main-integration-not-requested'] : []),
        ...(!state.external?.confirmed ? ['source-external-proof-missing'] : []),
        ...(!state.tools.includes(state.task.status === 'verified' ? 'apply_subagent_changes'
          : 'verify_subagent_result') ? ['integration-tool-unavailable'] : []),
        ...(delivery.status !== 'available' ? ['sealed-delivery-unavailable'] : []),
        'source-integration-proof-incomplete',
      ], { taskId: delivery.taskId, taskSha256: delivery.taskSha256,
        privateSourceSha256: delivery.privateSourceSha256, key: focus?.key }, 'integration'));
    if (focus && !claimed) return { focus, records };
  }
  if (!records.length) records.push(preparationRecord('integration', 'absent', ['source-delivery-missing'], {}, 'integration'));
  return { focus: undefined, records };
}
