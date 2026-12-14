import { request } from 'node:http';

// The LocalAPI supports optimistic concurrency through ETag/If-Match. A CLI
// "serve off" cannot bind its mutation to the ownership snapshot we inspected.
export function createServeConfigClient({ socketPath = '/var/run/tailscale/tailscaled.sock', timeoutMs = 3000, maxBytes = 1024 * 1024 } = {}) {
  function command(method, body, etag) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, hostname: 'local-tailscaled.sock', path: '/localapi/v0/serve-config', method,
        headers: { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : {}) } }, (response) => {
        const chunks = []; let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            reject(Object.assign(new Error('Tailscale status exceeded its limit.'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
            response.destroy(); req.destroy();
          } else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200) return reject(Object.assign(new Error('Tailscale configuration request failed.'), { code: response.statusCode === 412 ? 'PREVIEW_CONFIG_CHANGED' : response.statusCode === 403 ? 'EACCES' : 'TAILSCALE_API_FAILED' }));
          resolve({ stdout: Buffer.concat(chunks).toString('utf8'), etag: response.headers.etag });
        });
      });
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('Tailscale configuration request timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
      req.on('close', () => clearTimeout(timer));
      req.on('error', reject);
      req.end(body);
    });
  }
  return {
    read: async () => {
      const result = await command('GET');
      // LocalAPI represents an empty config as null. Require its generation
      // header before interpreting this as verified empty configuration.
      if (result.stdout.trim() === 'null' && result.etag) result.stdout = '{}';
      return result;
    },
    write: (config, etag) => {
      if (typeof etag !== 'string' || !etag) throw Object.assign(new Error('Tailscale did not provide a configuration generation.'), { code: 'PREVIEW_ETAG_REQUIRED' });
      return command('POST', JSON.stringify(config), etag);
    },
  };
}
