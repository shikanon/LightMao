import { isCanvasDocument, isWebDocument } from '../../../../packages/shared/artifacts';
import { projectMediaKind, validProjectPath } from './media-canvas-state';

export function linkedProjectPath(target: string, root: string) {
  let path = target.trim().replace(/#L\d+(?:-L?\d+)?$/, '');
  try { path = decodeURIComponent(path); } catch { return; }
  const absolute = /^(?:file|computer):\/\/\//i.test(path);
  if (absolute) path = path.slice(path.indexOf(':///') + 3);
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root);
  if (windows) {
    path = path.replaceAll('\\', '/').replace(/^\/([a-z]:\/)/i, '$1');
    root = root.replaceAll('\\', '/');
  }
  const prefix = root.replace(/\/+$/, '') + '/';
  // Finder and Markdown may spell the same accented project folder in NFD and NFC.
  // Compare only the root and keep the actual relative file name for native access.
  const relative = path.split('/').slice(prefix.split('/').length - 1).join('/');
  const candidate = path.slice(0, path.length - relative.length);
  if (root && (windows ? candidate.toLowerCase() === prefix.toLowerCase()
    : candidate.normalize('NFC') === prefix.normalize('NFC')))
    path = relative;
  else if (absolute) return;
  path = path.replace(/^\.\//, '');
  if (/^[a-z][\w+.-]*:|[?#*]/i.test(path) || !validProjectPath(path)) return;
  return path;
}

export function linkedProjectFile(target: string, root: string) {
  const path = linkedProjectPath(target, root);
  if (!path) return;
  if (projectMediaKind(path) || isCanvasDocument(path) || isWebDocument(path) ||
    /\.(pdf|docx|md|markdown|txt|json|csv|tsv|ya?ml|log|js|tsx?|jsx|css|py|rs|go|mp3|wav|m4a|aac|ogg|glb|gltf|obj)$/i.test(path))
    return path;
}
