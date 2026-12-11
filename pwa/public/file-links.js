// Resolve model-authored references without treating arbitrary text as a path.
// The browse-file API remains responsible for existence and access checks.
export function resolveWorkspaceFile(value, workspaceRoot, { inlineCode = false } = {}) {
  if (typeof value !== 'string' || !workspaceRoot?.startsWith('/')) return null;
  let reference = value.trim();
  if (reference.startsWith('<') && reference.endsWith('>')) reference = reference.slice(1, -1);
  try { reference = decodeURIComponent(reference); } catch { return null; }
  const filenameWithLine = /^[^/:\s]+\.[^/:\s]+:\d+(?::\d+)?$/.test(reference);
  if (!reference || /[\x00-\x1f\x7f\\]/.test(reference) || reference.startsWith('//')) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(reference) && !filenameWithLine) return null;
  reference = reference.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/, '');
  if (/[?#]/.test(reference) || reference.endsWith('/')) return null;
  const root = workspaceRoot.replace(/\/+$/, '');
  if (reference.startsWith('/')) {
    if (!reference.startsWith(`${root}/`)) return null;
    reference = reference.slice(root.length + 1);
  } else if (inlineCode && !reference.includes('/')) {
    // A lone filename in code is frequently a command or identifier.
    return null;
  }
  const parts = [];
  for (const part of reference.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}
