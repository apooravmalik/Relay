// Detection only offers controls. The controller must authorize every listener.
export function localPreviewUrl(value) {
  try {
    const text = String(value);
    if (!/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d+/i.test(text)) return null;
    const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || Number(url.port) < 1024 || Number(url.port) > 65535) return null;
    return url;
  } catch { return null; }
}

export function localPreviewUrls(text) {
  const urls = new Map();
  const pattern = /(?<![\w.@/:\-])(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?=[/?#)\],`\s]|$|[.;!](?=\s|$))(?:[/?#][^\s<>`"')\]]*)?/gi;
  for (const match of String(text || '').matchAll(pattern)) {
    const value = match[0].replace(/[.,;!]+$/, '');
    const url = localPreviewUrl(value);
    if (url) urls.set(url.href, url);
  }
  return [...urls.values()];
}

export function localPreviewPorts(text) {
  return [...new Set(localPreviewUrls(text).map((url) => Number(url.port)))];
}

export function previewTarget(preview, source) {
  const target = new URL(preview.url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Invalid private preview URL.');
  if (source) {
    if (!preview.saved || source.pathname !== '/') target.pathname = source.pathname;
    target.search = source.search;
    target.hash = source.hash;
  }
  return { ...preview, url: target.href };
}
