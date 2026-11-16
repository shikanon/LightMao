export const producerSource = `extends RefCounted
signal impact(payload: Dictionary)
`;
export const badAdapter = 'last = {"actor":str(values[0]),"target":"","damage":0,"critical":false}';
export const goodAdapter = 'last = values[0].duplicate(true)';
export const consumerSource = `extends RefCounted
var last = {}
func bind_source(source):
\tsource.impact.connect(func(value): _accept(["payload"], [value]))
func _accept(_names, values):
\t${badAdapter}
func observe(): return last
`;
export const probeCase = {
  producer: 'gameplay/source.gd', consumer: 'runtime/sink.gd', signal: 'impact',
  args: [{ actor: 'unit-alpha', target: 'unit-beta', damage: 37, critical: true }],
  binding: { mode: 'bind' as const, method: 'bind_source' }, observeMethod: 'observe',
  assertions: [
    { path: '/actor', equals: 'unit-alpha' }, { path: '/target', equals: 'unit-beta' },
    { path: '/damage', equals: 37 }, { path: '/critical', equals: true },
  ],
};
