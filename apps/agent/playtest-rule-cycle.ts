import { createHash } from 'node:crypto';
import {
  isBoundedDiagnosticJson,
  type DecisionObservation,
  type ObservedAction,
} from '../../packages/shared/system-one.ts';
import type {
  PlaytestActionCycle,
  PlaytestActionRule,
  PlaytestRuleEffectGap,
  PlaytestStageRuleGap,
  PlaytestStartRuleGap,
} from '../../packages/shared/types.ts';
import { playtestConditionMatches, playtestConditionValue } from './playtest-conditions.ts';

const repeats = 3;
const maxPeriod = 8;
const minimumUncoveredMs = 4000;
type Transition = PlaytestActionCycle['transitions'][number];

function stateHash(observation: DecisionObservation) {
  if (!observation.gameState || !isBoundedDiagnosticJson(observation.gameState)) return;
  // Native sample ids and clocks advance even if the declared game and every
  // available control return to the same state. Keep the full game state.
  const signature = JSON.stringify(
    [
      observation.url,
      observation.title,
      observation.text,
      observation.gameState,
      observation.actions,
    ],
    (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
  );
  return createHash('sha256').update(signature).digest('hex');
}

export function browserInputActions(observation: DecisionObservation) {
  return observation.actions.filter(
    ({ operation }) => operation === 'CLICK' || operation === 'PRESS_KEY',
  );
}

export function observedBrowserRuleAction(inputs: ObservedAction[], id: string) {
  return (
    inputs.find((action) => action.id === id) ??
    (/^[\w:-]{1,60}$/.test(id)
      ? inputs.find((action) => action.operation === 'PRESS_KEY' && action.id === 'game:' + id)
      : undefined)
  );
}

/** Observe stable gaps in the supplied rules without choosing or replaying inputs. */
export class BrowserRuleCoverage {
  private first?: { id: string; sha256: string; started: number };
  private lastInput?: {
    observationId: string;
    actionId: string;
    ruleIndex: number;
    unchangedState?: string;
  };

  constructor(
    private readonly sourceSha256: string,
    private readonly rules: readonly PlaytestActionRule[],
  ) {}

  reset() {
    this.first = undefined;
  }

  recordInput(
    before: DecisionObservation,
    after: DecisionObservation,
    action: ObservedAction,
    ruleIndex: number,
  ) {
    this.reset();
    const state = stateHash(before);
    this.lastInput = {
      observationId: before.id, actionId: action.id, ruleIndex,
      unchangedState: state === stateHash(after) ? state : undefined,
    };
  }

  recordEffect(
    observation: DecisionObservation,
    now: number,
    ruleIndex: number,
    confirmedInputActions: number,
    waitForStageRule: boolean,
  ): PlaytestRuleEffectGap | undefined {
    const input = this.lastInput;
    const actions = browserInputActions(observation);
    if (!input || input.ruleIndex !== ruleIndex) {
      this.reset();
      return;
    }
    const current = this.rules[ruleIndex];
    // Only an identical subset proves that the first-match rule always wins.
    // The later action must also be executable in this actual observation.
    for (let index = ruleIndex + 1; index < this.rules.length; index++) {
      const rule = this.rules[index];
      const action = observedBrowserRuleAction(actions, rule.actionId);
      if (
        !action || action.id === input.actionId ||
        !rule.when.every((condition) => playtestConditionMatches(condition, observation.gameState)) ||
        !current.when.every(({ field, op, value }) =>
          rule.when.some((condition) => condition.field === field && condition.op === op && condition.value === value),
        )
      ) continue;
      const gap = this.stable(observation, [action, ...actions.filter(({ id }) => id !== action.id)], now, false);
      if (gap) return {
        ...gap, ruleIndex, actionId: input.actionId, inputObservationId: input.observationId,
        confirmedInputActions, shadowedRule: { ruleIndex: index, actionId: action.id },
      };
      return;
    }
    if (
      waitForStageRule ||
      !input.unchangedState ||
      input.unchangedState !== stateHash(observation) ||
      !actions.some((action) => action.id !== input.actionId)
    ) {
      input.unchangedState = undefined;
      this.reset();
      return;
    }
    // The rule sees gameState and controls. An unrelated render clock in
    // supplementary diagnostics is not an effect of the confirmed input.
    const gap = this.stable(observation, actions, now, false);
    if (gap)
      return {
        ...gap,
        ruleIndex,
        actionId: input.actionId,
        inputObservationId: input.observationId,
        confirmedInputActions,
      };
  }

  recordStart(observation: DecisionObservation, now: number): PlaytestStartRuleGap | undefined {
    const inputs = browserInputActions(observation);
    if (
      !inputs.length ||
      this.rules.some((rule) => observedBrowserRuleAction(inputs, rule.actionId))
    ) {
      this.reset();
      return;
    }
    return this.stable(observation, inputs, now);
  }

  recordStage(
    observation: DecisionObservation,
    now: number,
    confirmedInputActions: number,
  ): PlaytestStageRuleGap | undefined {
    const inputs = browserInputActions(observation);
    const state = observation.gameState;
    const phase = state?.phase;
    const phaseGuard = (condition: PlaytestActionRule['when'][number]) =>
      condition.field === 'phase' && condition.op === 'eq';
    const applicable = this.rules.filter(
      (rule) =>
        observedBrowserRuleAction(inputs, rule.actionId) &&
        !rule.when.some((condition) => phaseGuard(condition) && condition.value !== phase),
    );
    if (
      typeof phase !== 'string' ||
      !phase ||
      phase.length > 80 ||
      !applicable.length ||
      applicable.some((rule) => !rule.when.some(phaseGuard))
    ) {
      this.reset();
      return;
    }
    // Diagnose a skipped value once an explicit integer sequence has started.
    // Keep waiting for future-only, unspecified or ranged guards.
    const numbered = (condition: PlaytestActionRule['when'][number]) =>
      condition.op === 'eq' && typeof condition.value === 'number' &&
      Number.isSafeInteger(condition.value);
    for (const { field } of applicable[0].when.filter(numbered)) {
      const observedValue = playtestConditionValue(state, field);
      if (typeof observedValue !== 'number' || !Number.isSafeInteger(observedValue)) continue;
      const ruleValues = applicable.map(
        (rule) => rule.when.find((condition) => condition.field === field && numbered(condition))?.value,
      );
      if (
        !ruleValues.every((value) => typeof value === 'number' && value !== observedValue) ||
        !ruleValues.some((value) => typeof value === 'number' && value < observedValue)
      )
        continue;
      const gap = this.stable(observation, inputs, now, false);
      if (gap)
        return {
          ...gap,
          phase,
          field,
          observedValue,
          ruleValues: [...new Set(ruleValues as number[])].sort((a, b) => a - b),
          confirmedInputActions,
        };
      return;
    }
    this.reset();
  }

  private stable(
    observation: DecisionObservation,
    inputs: ObservedAction[],
    now: number,
    includeDeclaredDiagnostics = true,
  ): PlaytestStartRuleGap | undefined {
    const state = stateHash(observation);
    const diagnostics = observation.runtimeDiagnostics;
    if (!state) {
      this.reset();
      return;
    }
    const videos = diagnostics?.browser.videos.filter((video) => video.visible);
    const sha256 = createHash('sha256')
      .update(
        JSON.stringify([
          state,
          videos,
          includeDeclaredDiagnostics ? diagnostics?.gameDeclared.data : undefined,
        ]),
      )
      .digest('hex');
    if (this.first?.sha256 !== sha256) this.first = { id: observation.id, sha256, started: now };
    const unchangedMs = Math.floor(now - this.first.started);
    if (unchangedMs < minimumUncoveredMs || this.first.id === observation.id) return;
    return {
      sourceSha256: this.sourceSha256,
      firstObservationId: this.first.id,
      lastObservationId: observation.id,
      stateSha256: sha256,
      unchangedMs,
      observedInputActionIds: inputs.slice(0, 8).map((input) => input.id),
      omittedActionCount: Math.max(0, inputs.length - 8),
    };
  }
}

/** Recognize exact closed cycles without imposing a total input budget.
 * Waiting and stale observations break continuity. Only call after confirmed input. */
export class BrowserRuleCycleDetector {
  private recent: { transition: Transition; signature: string }[] = [];

  constructor(private readonly sourceSha256: string) {}

  reset() {
    this.recent.length = 0;
  }

  record(
    before: DecisionObservation,
    after: DecisionObservation,
    action: ObservedAction,
    ruleIndex: number,
    inputCount: number,
  ): PlaytestActionCycle | undefined {
    const operation = action.operation;
    if (operation !== 'CLICK' && operation !== 'PRESS_KEY') {
      this.reset();
      return;
    }
    const from = stateHash(before),
      to = stateHash(after);
    if (!from || !to) {
      this.reset();
      return;
    }
    const previous = this.recent.at(-1);
    if (previous && previous.transition.toStateSha256 !== from) this.reset();
    const transition: Transition = {
      actionId: action.id,
      operation,
      ruleIndex,
      fromObservationId: before.id,
      toObservationId: after.id,
      fromStateSha256: from,
      toStateSha256: to,
    };
    const signature = JSON.stringify([ruleIndex, action.id, operation, from, to]);
    this.recent.push({ transition, signature });
    if (this.recent.length > repeats * maxPeriod) this.recent.shift();
    for (let period = 1; period * repeats <= this.recent.length; period++) {
      const span = this.recent.slice(-period * repeats);
      if (span[0].transition.fromStateSha256 !== to) continue;
      if (!span.every((entry, index) => entry.signature === span[index % period].signature))
        continue;
      return {
        sourceSha256: this.sourceSha256,
        period,
        repeats,
        firstInput: inputCount - span.length + 1,
        lastInput: inputCount,
        transitions: span.map((entry) => entry.transition),
      };
    }
  }
}
