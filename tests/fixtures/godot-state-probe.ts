export const stateProducer = `extends RefCounted
var tick = 0
func snapshot():
\ttick += 1
\treturn {"units":[{"id":"hero","key":"monk","hp":100-tick}],"tick":tick}
func invalid(): return Vector2.ONE
`;
export const stateBad = 'last = {"units":[{"id":u.id,"kind":u.get("kind","goblin"),"hp":u.hp}],"tick":state.tick}';
export const stateGood = 'last = {"units":[{"id":u.id,"kind":u.key,"hp":u.hp}],"tick":state.tick}';
export const stateConsumer = `extends RefCounted
var last = {}
func accept(state):
\tvar u = state.units[0]
\t${stateBad}
func observe(): return last
`;
export const stateCase = {
  producer: 'gameplay/source.gd', consumer: 'runtime/sink.gd',
  steps: [{ method: 'snapshot', args: [], consumeMethod: 'accept' }],
  observeMethod: 'observe',
  assertions: [{ path: '/0/units/0/kind', equalsResult: '/0/units/0/key' },
    { path: '/0/units/0/hp', equalsResult: '/0/units/0/hp' }],
};
