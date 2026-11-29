import { isCanvasDocument, isWebDocument } from '../../../../packages/shared/artifacts';
import { projectMediaKind, validProjectPath } from './media-canvas-state';

export function linkedProjectFile(target: string, root: string) {
  let path = target.trim().replace(/#L\d+(?:-L?\d+)?$/, '');
  try { path = decodeURIComponent(path); } catch { return; }
  const absolute = /^(?:file|computer):\/\/\//i.test(path);
  if (absolute) path = path.slice(path.indexOf(':///') + 3);
  const prefix = root.replace(/\/+$/, '') + '/';
  if (root && path.startsWith(prefix)) path = path.slice(prefix.length);
  else if (absolute) return;
  path = path.replace(/^\.\//, '');
  if (/^[a-z][\w+.-]*:|[?#]/i.test(path) || !validProjectPath(path)) return;
  if (projectMediaKind(path) || isCanvasDocument(path) || isWebDocument(path) ||
    /\.(pdf|docx|md|markdown|txt|json|csv|tsv|ya?ml|log|js|tsx?|jsx|css|py|rs|go|mp3|wav|m4a|aac|ogg|glb|gltf|obj)$/i.test(path))
    return path;
}
