import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { godotStateProbeSchema, godotStateProbeStepSchema, godotStateProbeReportSchema,
  type GodotStateProbe, type GodotStateProbeReport } from '../../packages/shared/godot-state-probe.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { godotSignalProbePointer } from './godot-signal-probe.ts';

export const godotStateProbeDriverPath = 'lightmao_state_probe.gd';
export const godotStateProbePrefix = 'LIGHTMAO_STATE_PROBE:';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

/** Execute only in the existing engine sandbox. Native returns are captured
 * before consumption, never reconstructed from a model's sample payload. */
export function godotStateProbeHarness(raw: GodotStateProbe, nonce: string) {
  const spec = godotStateProbeSchema.parse(raw);
  if (!/^[a-f0-9]{64}$/u.test(nonce)) throw Error('状态探针身份无效');
  return `extends SceneTree
const SPEC = ${JSON.stringify(JSON.stringify(spec))}
const NONCE = "${nonce}"
var producer = null
var consumer = null
var steps = []
var before = null
var unsupported = false
var value_count = 0

func _initialize(): call_deferred("_probe")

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

func _declared(script, instance, method):
\tif not instance.has_method(method): return false
\tfor info in script.get_script_method_list():
\t\tif str(info.name) == method: return true
\treturn false

func _finish(reason):
\tvar data = {"protocol":"godot-state-probe-wire-v1","nonce":NONCE,"reason":reason,"unsupported":unsupported,"before":before,"steps":steps}
\tvar encoded = JSON.stringify(data)
\tif encoded.to_utf8_buffer().size() > 24000:
\t\tencoded = JSON.stringify({"protocol":"godot-state-probe-wire-v1","nonce":NONCE,"reason":"observation_budget","unsupported":true,"before":null,"steps":[]})
\tprint("${godotStateProbePrefix}" + encoded)
\tfor instance in [consumer, producer]:
\t\tif instance is Node and is_instance_valid(instance): instance.free()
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
\tif not _declared(c_script, consumer, spec.observeMethod):
\t\t_finish("observer_method_missing"); return
\tif spec.attachNodes:
\t\tfor instance in [producer, consumer]:
\t\t\tif instance is Node: root.add_child(instance)
\tfor setup in spec.setup:
\t\tvar instance = producer if setup.target == "producer" else consumer
\t\tvar script = p_script if setup.target == "producer" else c_script
\t\tif not _declared(script, instance, setup.method):
\t\t\t_finish("setup_method_missing"); return
\t\tinstance.callv(setup.method, setup.args)
\tvalue_count = 0
\tbefore = _json(consumer.call(spec.observeMethod))
\tif unsupported: _finish("non_json_observation"); return
\tfor index in range(spec.steps.size()):
\t\tvar step = spec.steps[index]
\t\tif not _declared(p_script, producer, step.method):
\t\t\t_finish("producer_method_missing"); return
\t\tif step.has("consumeMethod") and not _declared(c_script, consumer, step.consumeMethod):
\t\t\t_finish("consumer_method_missing"); return
\t\tvar actual_result = producer.callv(step.method, step.args)
\t\tvalue_count = 0
\t\tvar returned = _json(actual_result)
\t\tif unsupported: _finish("non_json_producer_return"); return
\t\tvar row = {"index":index,"method":step.method,"result":returned}
\t\tif step.has("consumeMethod"):
\t\t\trow["consumeMethod"] = step.consumeMethod
\t\t\tvar consumer_result = consumer.call(step.consumeMethod, actual_result)
\t\t\tvalue_count = 0
\t\t\trow["consumerResult"] = _json(consumer_result)
\t\t\tif unsupported: _finish("non_json_consumer_return"); return
\t\tfor frame in range(spec.settleFrames): await process_frame
\t\tvalue_count = 0
\t\trow["after"] = _json(consumer.call(spec.observeMethod))
\t\tif unsupported: _finish("non_json_observation"); return
\t\tsteps.append(row)
\t_finish("")
`;
}

const wireSchema = z.object({
  protocol: z.literal('godot-state-probe-wire-v1'), nonce: z.string(),
  reason: z.string().max(200), unsupported: z.boolean(), before: z.json(),
  steps: z.array(godotStateProbeStepSchema).max(8),
}).strict();

export function readGodotStateProbe(
  raw: GodotStateProbe, source: EngineSnapshot, driverSha256: string, nonce: string, stdout: string,
): GodotStateProbeReport {
  const input = godotStateProbeSchema.parse(raw);
  if (source.sha256 !== hash(JSON.stringify(source.files)) || source.sha256 !== input.sourceSha256 ||
    source.totalBytes !== source.files.reduce((n, f) => n + f.bytes, 0) ||
    new Set(source.files.map(f => f.path)).size !== source.files.length ||
    driverSha256 !== hash(godotStateProbeHarness(input, nonce)))
    throw Error('状态探针缺少当前源码或固定驱动指纹');
  const producer = source.files.find(f => f.path === input.producer);
  const consumer = source.files.find(f => f.path === input.consumer);
  if (!producer || !consumer) throw Error('状态探针模块未在输入快照中');
  const report: GodotStateProbeReport = {
    protocol: 'godot-state-probe-v1', sourceSha256: source.sha256, driverSha256,
    producer: { path: producer.path, sha256: producer.sha256 },
    consumer: { path: consumer.path, sha256: consumer.sha256 },
    steps: [], assertions: [], status: 'unavailable',
    inputOrigin: 'host-called-producer-methods', transferOrigin: 'native-producer-return',
    consumerObservationOrigin: 'project-method-return',
    scope: 'producer-return-consumer-interface-diagnostic', grantsAcceptance: false,
  };
  const rows = stdout.split('\n').filter(s => s.startsWith(godotStateProbePrefix));
  if (rows.length !== 1 || Buffer.byteLength(rows[0]) > 24000) {
    report.reason = 'missing_or_duplicate_probe_response'; return report;
  }
  let wire: z.infer<typeof wireSchema>;
  try { wire = wireSchema.parse(JSON.parse(rows[0].slice(godotStateProbePrefix.length))); }
  catch { report.reason = 'invalid_probe_response'; return report; }
  if (wire.nonce !== nonce) { report.reason = 'probe_identity_mismatch'; return report; }
  report.steps = wire.steps; report.before = wire.before;
  if (wire.reason || wire.unsupported) {
    report.reason = wire.reason || 'non_json_observation'; return report;
  }
  if (!isDeepStrictEqual(wire.steps.map(s => ({
    index: s.index, method: s.method, ...(s.consumeMethod ? { consumeMethod: s.consumeMethod } : {}),
  })), input.steps.map((s, index) => ({
    index, method: s.method, ...(s.consumeMethod ? { consumeMethod: s.consumeMethod } : {}),
  }))) || wire.steps.some(s => !!s.consumeMethod !== Object.hasOwn(s, 'consumerResult'))) {
    report.reason = 'incomplete_state_transfer_steps'; return report;
  }
  const observations = wire.steps.map(s => s.after), results = wire.steps.map(s => s.result);
  report.assertions = godotStateProbeReportSchema.shape.assertions.parse(input.assertions.map(a => {
    const observed = godotSignalProbePointer(observations, a.path);
    const expected = 'equalsResult' in a ? godotSignalProbePointer(results, a.equalsResult)
      : { missing: false, observed: a.equals };
    return { ...a, passed: !observed.missing && !expected.missing &&
      isDeepStrictEqual(observed.observed, expected.observed),
      observedMissing: observed.missing, ...(!observed.missing ? { observed: observed.observed } : {}),
      ...('equalsResult' in a ? { expectedMissing: expected.missing,
        ...(!expected.missing ? { expected: expected.observed } : {}) } : {}) };
  }));
  report.status = report.assertions.every(a => a.passed) ? 'passed' : 'mismatch';
  return report;
}
