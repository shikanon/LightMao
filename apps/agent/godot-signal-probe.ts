import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { godotSignalProbeSchema, type GodotSignalProbe, type GodotSignalProbeReport } from '../../packages/shared/godot-signal-probe.ts';

export const godotSignalProbeDriverPath = 'lightmao_signal_probe.gd';
export const godotSignalProbePrefix = 'LIGHTMAO_SIGNAL_PROBE:';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

/** Fixed driver only. Methods or explicit injection provide the input.
 * Observations are project returns, never player, pixel or sound evidence. */
export function godotSignalProbeHarness(raw: GodotSignalProbe, nonce: string) {
  const input = godotSignalProbeSchema.parse(raw);
  if (!/^[a-f0-9]{64}$/u.test(nonce)) throw Error('事件探针身份无效');
  const produced = !!input.emission;
  return `extends SceneTree
const SPEC = ${JSON.stringify(JSON.stringify(input))}
const NONCE = "${nonce}"
var captured = []
var unsupported = false
var value_count = 0
var producer = null
var consumer = null${produced ? '\nvar method_calls = []' : ''}

func _initialize():
\tcall_deferred("_probe")

func _json(value, depth = 0):
\tvalue_count += 1
\tif depth > 8 or value_count > 2048:
\t\tunsupported = true
\t\treturn null
\tmatch typeof(value):
\t\tTYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
\t\t\tif value is String and value.length() > 4000: unsupported = true
\t\t\tif value is int and abs(value) > 9007199254740991: unsupported = true
\t\t\treturn value
\t\tTYPE_FLOAT:
\t\t\tif not is_finite(value) or abs(value) > 9007199254740991:
\t\t\t\tunsupported = true
\t\t\t\treturn null
\t\t\treturn value
\t\tTYPE_ARRAY:
\t\t\tif value.size() > 128: unsupported = true; return null
\t\t\tvar out = []
\t\t\tfor item in value: out.append(_json(item, depth + 1))
\t\t\treturn out
\t\tTYPE_DICTIONARY:
\t\t\tif value.size() > 128: unsupported = true; return null
\t\t\tvar out = {}
\t\t\tfor key in value:
\t\t\t\tif not (key is String or key is StringName) or str(key).length() > 300:
\t\t\t\t\tunsupported = true
\t\t\t\t\treturn null
\t\t\t\tout[str(key)] = _json(value[key], depth + 1)
\t\t\treturn out
\tunsupported = true
\treturn null

func _capture(values):
\tif captured.size() >= ${input.emission?.maxEvents ?? 2}:
\t\tunsupported = true
\t\treturn
${produced ? '\tvalue_count = 0\n' : ''}\tcaptured.append(_json(values))

func _capture_adapter(count):
\tmatch count:
\t\t0: return func(): _capture([])
\t\t1: return func(a): _capture([a])
\t\t2: return func(a,b): _capture([a,b])
\t\t3: return func(a,b,c): _capture([a,b,c])
\t\t4: return func(a,b,c,d): _capture([a,b,c,d])
\t\t5: return func(a,b,c,d,e): _capture([a,b,c,d,e])
\t\t6: return func(a,b,c,d,e,f): _capture([a,b,c,d,e,f])
\t\t7: return func(a,b,c,d,e,f,g): _capture([a,b,c,d,e,f,g])
\t\t8: return func(a,b,c,d,e,f,g,h): _capture([a,b,c,d,e,f,g,h])
\treturn Callable()

func _finish(reason, signature = [], before = null, after = null):
\tvar data = ${produced
  ? '{"protocol":"godot-produced-signal-probe-wire-v1","nonce":NONCE,"reason":reason,"signature":signature,"capturedArgs":captured,"before":before,"after":after,"unsupported":unsupported,"methodCalls":method_calls}'
  : '{"protocol":"godot-signal-probe-wire-v1","nonce":NONCE,"reason":reason,"signature":signature,"capturedArgs":captured,"before":before,"after":after,"unsupported":unsupported}'}
\tvar encoded = JSON.stringify(data)
\tif encoded.length() > 24000:
\t\tencoded = JSON.stringify(${produced
  ? '{"protocol":"godot-produced-signal-probe-wire-v1","nonce":NONCE,"reason":"observation_budget","signature":[],"capturedArgs":[],"before":null,"after":null,"unsupported":true,"methodCalls":[]}'
  : '{"protocol":"godot-signal-probe-wire-v1","nonce":NONCE,"reason":"observation_budget","signature":[],"capturedArgs":[],"before":null,"after":null,"unsupported":true}'})
\tprint("${godotSignalProbePrefix}" + encoded)
\tfor instance in [consumer, producer]:
\t\tif instance is Node and is_instance_valid(instance):
\t\t\tinstance.free()
\tquit()

func _probe():
\tvar spec = JSON.parse_string(SPEC)
\tvar p_script = load("res://" + spec.producer)
\tvar c_script = load("res://" + spec.consumer)
\tif not (p_script is Script and c_script is Script) or not p_script.can_instantiate() or not c_script.can_instantiate():
\t\t_finish("module_not_instantiable"); return
\tproducer = p_script.new()
\tconsumer = c_script.new()
\tif not ((producer is Node or producer is RefCounted) and (consumer is Node or consumer is RefCounted)):
\t\t_finish("unsupported_instance_type"); return
\tif spec.attachNodes:
\t\tfor instance in [producer, consumer]:
\t\t\tif instance is Node: root.add_child(instance)
\tfor step in spec.setup:
\t\tvar instance = producer if step.target == "producer" else consumer
\t\tif not instance.has_method(step.method):
\t\t\t_finish("setup_method_missing"); return
\t\tinstance.callv(step.method, step.args)
\tif not producer.has_signal(spec.signal) or not consumer.has_method(spec.observeMethod):
\t\t_finish("signal_or_observer_missing"); return
\tvar signature = []
\tfor signal_info in producer.get_signal_list():
\t\tif str(signal_info.name) == spec.signal:
\t\t\tfor arg in signal_info.args:
\t\t\t\tsignature.append({"name":str(arg.name),"type":int(arg.type),"className":str(arg.class_name)})
\tif ${produced ? 'signature.size() > 8' : 'signature.size() != spec.args.size() or signature.size() > 8'}:
\t\t_finish("signal_arity_mismatch", signature); return
\tif not consumer.has_method(spec.binding.method):
\t\t_finish("binding_method_missing", signature); return
\tif spec.binding.mode == "bind":
\t\tconsumer.call(spec.binding.method, producer)
\telse:
\t\tif producer.connect(spec.signal, Callable(consumer, spec.binding.method)) != OK:
\t\t\t_finish("consumer_connect_failed", signature); return
\tvar consumer_connected = false
\tfor connection in producer.get_signal_connection_list(spec.signal):
\t\tif connection.callable.get_object() == consumer: consumer_connected = true
\tif not consumer_connected:
\t\t_finish("consumer_signal_connection_missing", signature); return
\tvar callback = _capture_adapter(signature.size())
\tif producer.connect(spec.signal, callback) != OK:
\t\t_finish("capture_connect_failed", signature); return
\tvalue_count = 0
\tvar before = _json(consumer.call(spec.observeMethod))
${produced ? `\tfor index in range(spec.emission.calls.size()):
\t\tvar step = spec.emission.calls[index]
\t\tvar declared_method = false
\t\tfor info in p_script.get_script_method_list():
\t\t\tif str(info.name) == step.method: declared_method = true
\t\tif not declared_method or not producer.has_method(step.method):
\t\t\t_finish("trigger_method_missing", signature, before); return
\t\tfor iteration in range(step.repeat):
\t\t\tvar result = producer.callv(step.method, step.args)
\t\t\tvalue_count = 0
\t\t\tmethod_calls.append({"index":index,"iteration":iteration,"result":_json(result)})
\t\t\tif unsupported:
\t\t\t\t_finish("event_or_result_budget", signature, before); return`
  : '\tproducer.callv("emit_signal", [spec.signal] + spec.args)'}
\tfor frame in range(spec.settleFrames): await process_frame
\tvalue_count = 0
\tvar after = _json(consumer.call(spec.observeMethod))
\t_finish("" if not unsupported else "non_json_observation", signature, before, after)
`;
}

const wireSchema = z.object({
  protocol: z.literal('godot-signal-probe-wire-v1'), nonce: z.string(),
  reason: z.string().max(200),
  signature: z.array(z.object({
    name: z.string().max(300), type: z.number().int().min(0).max(64), className: z.string().max(300),
  }).strict()).max(8),
  capturedArgs: z.array(z.array(z.json()).max(8)).max(2),
  before: z.json(), after: z.json(), unsupported: z.boolean(),
}).strict();
const producedWireSchema = wireSchema.extend({
  protocol: z.literal('godot-produced-signal-probe-wire-v1'),
  capturedArgs: z.array(z.array(z.json()).max(8)).max(32),
  methodCalls: z.array(z.object({
    index: z.number().int().min(0).max(7), iteration: z.number().int().min(0).max(119),
    result: z.json(),
  }).strict()).max(240),
}).strict();

/** JSON Pointer over own properties only. Missing is not equal to null, a
 * default value, an inherited key, or an out-of-bounds array element. */
export function godotSignalProbePointer(value: unknown, pointer: string) {
  let observed = value;
  if (!pointer) return { missing: false, observed };
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/gu, '/').replace(/~0/gu, '~');
    if (!observed || typeof observed !== 'object' ||
      !Object.prototype.hasOwnProperty.call(observed, key) ||
      Array.isArray(observed) && !/^(0|[1-9][0-9]*)$/u.test(key))
      return { missing: true };
    observed = (observed as Record<string, unknown>)[key];
  }
  return { missing: false, observed };
}

export function readGodotSignalProbe(
  input: GodotSignalProbe, source: EngineSnapshot, driverSha256: string,
  nonce: string, stdout: string,
): GodotSignalProbeReport {
  input = godotSignalProbeSchema.parse(input);
  if (source.sha256 !== hash(JSON.stringify(source.files)) ||
    source.sha256 !== input.sourceSha256 ||
    source.totalBytes !== source.files.reduce((n, f) => n + f.bytes, 0) ||
    new Set(source.files.map(f => f.path)).size !== source.files.length ||
    driverSha256 !== hash(godotSignalProbeHarness(input, nonce)))
    throw Error('事件探针缺少当前源码或固定驱动指纹');
  const producer = source.files.find(f => f.path === input.producer);
  const consumer = source.files.find(f => f.path === input.consumer);
  if (!producer || !consumer) throw Error('事件探针模块未在原输入快照中');
  const report: GodotSignalProbeReport = {
    sourceSha256: source.sha256, driverSha256,
    producer: { path: producer.path, sha256: producer.sha256 },
    consumer: { path: consumer.path, sha256: consumer.sha256 },
    signal: input.signal, signature: [], capturedArgs: [],
    assertions: [], status: 'unavailable',
    ...(input.emission ? {
      protocol: 'godot-produced-signal-probe-v1', emission: input.emission, methodCalls: [],
      inputOrigin: 'host-called-producer-methods',
      scope: 'producer-method-event-interface-diagnostic',
    } as const : {
      protocol: 'godot-signal-probe-v1', injectedArgs: input.args!, inputOrigin: 'host-injected-signal',
      scope: 'single-injected-event-interface-diagnostic',
    } as const),
    consumerObservationOrigin: 'project-method-return', grantsAcceptance: false,
  };
  const rows = stdout.split('\n').filter(line => line.startsWith(godotSignalProbePrefix));
  if (rows.length !== 1 || Buffer.byteLength(rows[0]) > 24000) {
    report.reason = 'missing_or_duplicate_probe_response'; return report;
  }
  let wire: z.infer<typeof wireSchema> | z.infer<typeof producedWireSchema>;
  try {
    wire = (input.emission ? producedWireSchema : wireSchema)
      .parse(JSON.parse(rows[0].slice(godotSignalProbePrefix.length)));
  } catch { report.reason = 'invalid_probe_response'; return report; }
  if (wire.nonce !== nonce) { report.reason = 'probe_identity_mismatch'; return report; }
  report.signature = wire.signature;
  report.capturedArgs = wire.capturedArgs;
  if ('methodCalls' in wire) report.methodCalls = wire.methodCalls;
  if (wire.reason || wire.unsupported) {
    report.reason = wire.reason || 'non_json_observation';
    return report;
  }
  if (input.emission) {
    const expectedCalls = input.emission.calls.flatMap((call, index) =>
      Array.from({ length: call.repeat }, (_, iteration) => ({ index, iteration })));
    if (!('methodCalls' in wire) ||
      !isDeepStrictEqual(wire.methodCalls.map(({ index, iteration }) => ({ index, iteration })), expectedCalls)) {
      report.reason = 'incomplete_producer_method_calls'; return report;
    }
    if (wire.capturedArgs.length < input.emission.minEvents ||
      wire.capturedArgs.length > input.emission.maxEvents) {
      report.reason = 'produced_signal_event_count_mismatch'; return report;
    }
    if (wire.capturedArgs.some(args => args.length !== wire.signature.length)) {
      report.reason = 'produced_signal_arity_mismatch'; return report;
    }
  } else if (wire.signature.length !== input.args!.length ||
    !isDeepStrictEqual(wire.capturedArgs, [input.args])) {
    report.reason = 'captured_signal_arguments_mismatch'; return report;
  }
  report.before = wire.before; report.after = wire.after;
  report.assertions = input.assertions.map(assertion => {
    const value = godotSignalProbePointer(wire.after, assertion.path);
    const expected = 'equalsEvent' in assertion
      ? godotSignalProbePointer(wire.capturedArgs, assertion.equalsEvent)
      : { missing: false, observed: assertion.equals };
    return { ...assertion, passed: !value.missing && !expected.missing &&
      isDeepStrictEqual(value.observed, expected.observed),
      observedMissing: value.missing, ...(!value.missing ? { observed: value.observed } : {}),
      ...('equalsEvent' in assertion ? { expectedMissing: expected.missing,
        ...(!expected.missing ? { expected: expected.observed } : {}) } : {}) };
  });
  report.status = report.assertions.every(a => a.passed) ? 'passed' : 'mismatch';
  return report;
}
