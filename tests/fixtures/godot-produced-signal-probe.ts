export const producer = `extends RefCounted
signal skill(payload: Dictionary)
var count = 0
func cast(amount):
\tcount += 1
\tskill.emit({"caster":"hero","damages":[{"unit_id":"foe-" + str(count),"amount":amount + count}]})
\treturn {"count":count}
func silent(): return null
`;
export const bad = 'last = {"caster":payload.caster,"damages":[],"amount":payload.get("value",0)}';
export const good = 'last = payload.duplicate(true)';
export const consumer = `extends RefCounted
var last = {}
func accept(payload):
\t${bad}
func observe(): return last
`;
export const producedCase = {
  producer: 'gameplay/source.gd', consumer: 'runtime/sink.gd', signal: 'skill',
  emission: { calls: [{ method: 'cast', args: [36], repeat: 1 }], minEvents: 1, maxEvents: 1 },
  binding: { mode: 'direct' as const, method: 'accept' }, observeMethod: 'observe',
  assertions: [{ path: '/caster', equalsEvent: '/0/0/caster' },
    { path: '/damages', equalsEvent: '/0/0/damages' }],
};
