import { useEffect, useState } from 'react';
import { authenticatedFetch } from '../api';

export function useMediaUrl(path: string) {
  const [state, setState] = useState({ url: '', error: '' });
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    setState({ url: '', error: '' });
    if (path)
      void authenticatedFetch(path, { signal: controller.signal })
        .then(async (r) => {
          if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || '媒体读取失败');
          return r.blob();
        })
        .then((blob) => {
          if (!controller.signal.aborted) {
            objectUrl = URL.createObjectURL(blob);
            setState({ url: objectUrl, error: '' });
          }
        })
        .catch((e) => {
          if (!controller.signal.aborted) setState({ url: '', error: e.message });
        });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);
  return state;
}
