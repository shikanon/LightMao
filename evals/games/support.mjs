import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_VISION_MODEL } from '../../packages/shared/model-budget.ts';

export async function fingerprint(root) {
  const records = [];
  async function walk(prefix) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (entry.name.startsWith('.') && entry.name !== '.gdignore') continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else {
        if (!entry.isFile()) throw Error(`Non-regular artifact: ${path}`);
        const stat = await lstat(join(root, path));
        if (!stat.isFile() || stat.nlink !== 1) throw Error(`Invalid artifact: ${path}`);
        const hash = createHash('sha256')
          .update(await readFile(join(root, path)))
          .digest('hex');
        records.push([path, hash]);
      }
    }
  }
  await walk('');
  records.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return {
    files: Object.fromEntries(records),
    sha256: createHash('sha256')
      .update(records.map(([p, h]) => `${p}\t${h}\n`).join(''))
      .digest('hex'),
  };
}

export async function visionReview({ instructions, images, endpoint, key, seconds = 90 }) {
  if (!images.length) throw Error('Vision review requires actual image evidence');
  const gateway = new URL('chat/completions', endpoint.replace(/\/?$/, '/'));
  const model = process.env.ARK_VISION_MODEL_ID || DEFAULT_VISION_MODEL;
  const content = [{ type: 'text', text: instructions }];
  for (const image of images) {
    content.push(
      { type: 'text', text: image.label },
      {
        type: 'image_url',
        image_url: {
          url: `data:${image.mime};base64,${(await readFile(image.path)).toString('base64')}`,
        },
      },
    );
  }
  const res = await fetch(gateway, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(seconds * 1000),
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
      max_tokens: 1300,
      stream: false,
      temperature: 0,
      thinking: { type: 'disabled' },
    }),
  });
  if (!res.ok) throw Error(`Vision provider HTTP ${res.status}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw Error('Vision model returned no observation');
  return { model, text: text.trim(), usage: data.usage, requestId: res.headers.get('x-tt-logid') };
}

export async function captureBenchmarkInputs({ project, prompt, images, deadline, endpoint }) {
  if (!images.length) return { prompt };
  try {
    const observation = await visionReview({
      endpoint,
      seconds: Math.min(75, Math.max(5, Math.floor((deadline - Date.now()) / 1000))),
      instructions:
        'Describe these ordered benchmark reference images for a developer who cannot see them directly. Record visible layout, materials, landmarks, colors, spatial relations and depicted changes. Separate directly visible details from uncertain interpretation. Do not suggest a solution or invent behavior. Be concise.',
      images: images.map((path) => ({
        path: join(project.root, path),
        label: path,
        mime: 'image/jpeg',
      })),
    });
    return {
      prompt: `${prompt}\n\nObserved reference images (independent vision description, uncertain details may be wrong):\n${observation.text}`,
      visualInput: { status: 'described', ...observation },
    };
  } catch (error) {
    throw Error(`Reference image preprocessing failed: ${error.message}`);
  }
}
