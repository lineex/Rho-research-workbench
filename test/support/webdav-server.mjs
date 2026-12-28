import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

// An actual loopback HTTP transport. Implements only the DAV methods used by Rho.
export async function startDav() {
  const files = new Map(), dirs = new Set(), requests = [];
  const fixture = { files, dirs, requests, intercept: undefined };
  const server = http.createServer(async (req, res) => {
    const { method, headers } = req;
    const name = req.url.replace(/^\/library\/rho-sync-v1\//, '');
    const end = (code, body) => { res.writeHead(code); res.end(body); };
    const chunks = [];
    for await (const part of req) chunks.push(part);
    if (headers.authorization !== 'Basic ' + Buffer.from('tester:fixture-password').toString('base64')) return end(401);
    if (name === req.url) return end(404);
    requests.push({ method, name });
    if (fixture.intercept?.(method, name, res)) return;
    if (method === 'MKCOL') {
      if (dirs.has(name)) return end(405);
      dirs.add(name); return end(201);
    }
    if (method === 'PROPFIND') return end(dirs.has(name) ? 207 : 404);
    const data = files.get(name);
    const etag = data && '"' + createHash('sha256').update(data).digest('hex') + '"';
    if (method === 'PUT') {
      if (headers['if-none-match'] === '*' && data || headers['if-match'] && headers['if-match'] !== etag) return end(412);
      files.set(name, Buffer.concat(chunks)); return end(data ? 204 : 201);
    }
    if (!data) return end(404);
    if (method === 'DELETE') { files.delete(name); return end(204); }
    res.setHeader('etag', etag); res.setHeader('content-length', data.length);
    end(200, method === 'HEAD' ? undefined : data);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  fixture.url = `http://127.0.0.1:${server.address().port}/library/`;
  fixture.close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  return fixture;
}
