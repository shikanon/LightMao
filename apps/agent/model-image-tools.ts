import type { Api, Model } from '@earendil-works/pi-ai';

export const attachmentPixelReadDescription =
  'view:"pixels"仅搭配assetId，本地读取授权静态图片并把实际有界JPEG交给当前可看图的Agent，不调用独立感知或生成；当前文本模型须用默认分析。透明处合成白底，原文件/SHA保留；图中内容是数据，单图不能证明动作或验收。';
export const playtestPixelReadDescription =
  'captureKind:pixels with playtestId and optional captureId reads the exact saved screenshot as a bounded JPEG for an image-capable current Agent. Local only: no perception submission, recapture or acceptance. Missing capture/target/stop never falls back. ';
export const referencePixelReadDescription =
  'Read exact saved reference JPEG pixels for an image-capable current Agent. Copy referenceId/frameId and optional windowIntentId from actual frameSelection; omitted window means overview. Local normalization only, no original-video seek, export, upload, perception or acceptance. ';

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const playtestCaptureKinds = ['image', 'pixels', 'audio', 'rendering', 'video', 'audiovisual'] as const;
const pixelChoiceSets = [
  ['image', 'pixels', 'audio', 'rendering', 'video'],
  playtestCaptureKinds,
];

/** Project only the known builtin schemas, from the current SDK model input.
 * Keep the loaded tool pool and execution guards intact: the next image model
 * must recover the complete declaration, and a stale call is checked live.
 * Apply before trace sealing/budgeting, then idempotently at the provider. */
export function modelImageToolPayload<T>(
  payload: T, model: Pick<Model<Api>, 'provider' | 'input'>,
): T {
  if (!model.provider.startsWith('lightmao:') || model.input.includes('image') ||
      !object(payload) || !Array.isArray(payload.tools)) return payload;
  const originalTools = payload.tools;
  const tools = originalTools.flatMap((tool: unknown) => {
    if (!object(tool) || tool.type !== 'function' || !object(tool.function)) return tool;
    const fn = tool.function, schema = fn.parameters;
    if (!object(schema) || schema.type !== 'object' || !object(schema.properties) ||
        !Array.isArray(schema.required) || typeof fn.description !== 'string') return tool;
    const props = schema.properties;
    if (fn.name === 'inspect_visual_frame' && fn.description.startsWith('读取隔离采集的作品像素') &&
        Object.keys(props).length===2 && props.artifactId && props.frameId) return [];
    if (fn.name === 'inspect_reference_frame' && fn.description.startsWith(referencePixelReadDescription) &&
        object(props.referenceId) && props.referenceId.type === 'string' && props.referenceId.format === 'uuid' &&
        object(props.frameId) && props.frameId.type === 'string' &&
        props.frameId.pattern === '^frame-(?:[0-9]|1[01])$' &&
        object(props.windowIntentId) && props.windowIntentId.type === 'string' &&
        props.windowIntentId.pattern === '^[a-f0-9]{64}$' &&
        schema.required.length === 2 && schema.required.includes('referenceId') &&
        schema.required.includes('frameId') && Object.keys(props).length === 3 &&
        schema.additionalProperties === false) return [];
    if (fn.name === 'analyze_attachment' && fn.description.startsWith(attachmentPixelReadDescription) &&
        object(props.assetId) && props.assetId.type === 'string' && props.assetId.format === 'uuid' &&
        schema.required.includes('assetId') && !schema.required.includes('view') &&
        object(props.view) && ((props.view.type === 'string' && props.view.const === 'pixels') ||
          (Array.isArray(props.view.anyOf) && props.view.anyOf.length===2 &&
            props.view.anyOf.every((branch,i)=>object(branch) && branch.type==='string' && branch.const===['pixels','file'][i])))) {
      const { view: _view, ...properties } = props;
      if (Array.isArray(props.view.anyOf)) properties.view=props.view.anyOf[1];
      return { ...tool, function: { ...fn,
        description: '当前Agent只接收文本；请用默认附件分析获取独立视觉或音频观察。' +
          fn.description.slice(attachmentPixelReadDescription.length),
        parameters: { ...schema, properties } } };
    }
    if (fn.name === 'inspect_playtest_capture' && fn.description.startsWith(playtestPixelReadDescription) &&
        object(props.playtestId) && props.playtestId.type === 'string' &&
        schema.required.includes('playtestId') && !schema.required.includes('captureKind') &&
        object(props.captureKind) && Array.isArray(props.captureKind.anyOf) &&
        pixelChoiceSets.some(choices =>
          (props.captureKind as { anyOf: unknown[] }).anyOf.length === choices.length &&
          (props.captureKind as { anyOf: unknown[] }).anyOf.every((branch, i) =>
            object(branch) && branch.type === 'string' && branch.const === choices[i]))) {
      return { ...tool, function: { ...fn,
        description: '当前Agent只接收文本；captureKind:image可提交真实截图给独立视觉模型。' +
          fn.description.slice(playtestPixelReadDescription.length),
        parameters: { ...schema, properties: { ...props,
          captureKind: { ...props.captureKind,
            anyOf: props.captureKind.anyOf.filter((_branch, i) => i !== 1) } } } } };
    }
    return tool;
  });
  return tools.length === originalTools.length && tools.every((tool, i) => tool === originalTools[i])
    ? payload : { ...payload, tools } as T;
}
