// Share the same proxy and certificate rules across desktop shells. Only
// these network settings may cross from the GUI to full-access commands.
export function shellNetworkEnvironment(get: (name: string) => string | undefined) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'PIP_CERT',
  ]) {
    const value = get(key);
    if (value) env[key] = value;
  }
  // Never expose proxy passwords, query tokens or unvalidated settings to
  // arbitrary subprocesses. Preserve the user's bypass list.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
    const value = get(key) ?? get(key.toLowerCase());
    if (!value || /[\s@?#\\]/.test(value)) continue;
    try {
      const address = value.includes('://') ? value : 'http://' + value;
      if (!/^[a-z0-9]+:\/\/[^/]+\/?$/i.test(address)) continue;
      const url = new URL(address);
      const supported = ['http:', 'https:'].includes(url.protocol) ||
        (key === 'ALL_PROXY' && ['socks5:', 'socks5h:'].includes(url.protocol));
      if (supported && url.hostname && !url.username && !url.password) env[key] = address;
    } catch { /* Invalid proxy settings must not prevent starting a shell. */ }
  }
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.ALL_PROXY) {
    const bypass = (get('NO_PROXY') ?? get('no_proxy') ?? '').split(',').map(item => item.trim()).filter(Boolean);
    env.NO_PROXY = [...new Set([...bypass, 'localhost', '127.0.0.1', '::1', '[::1]'])].join(',');
  }
  if (env.HTTP_PROXY || env.HTTPS_PROXY) env.NODE_USE_ENV_PROXY = '1';
  return env;
}
