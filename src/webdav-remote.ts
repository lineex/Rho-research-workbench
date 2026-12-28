import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt } from 'node:crypto';
import { Fault, requireThat } from '@rho-workspace/plugin-contracts';

export interface DavConfig {
  url: string; username: string; password: string; passphrase: string;
  intervalMinutes: number; includeExternal: boolean;
}
export interface Version { id: string; at: string; files: number; bytes: number }
export const chunkSize = 4 * 1024 * 1024;
const maxManifest = 64 * 1024 * 1024;
const maxIndex = 8 * 1024 * 1024;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
const damaged = 'WebDAV data did not pass verification. Check the encryption passphrase and the remote files.';
const conflict = 'The remote version changed during sync. Previous snapshots are preserved. Preview the versions and retry.';
const integer = (x: number) => Number.isSafeInteger(x) && x >= 0;

export function readConfig(input: Record<string, unknown>, previous?: DavConfig): DavConfig {
  const { url, username, password, passphrase, intervalMinutes, includeExternal } = input;
  let address: URL;
  try { address = new URL(String(url)); } catch { throw new Fault('invalid', 'Enter a valid WebDAV directory URL.'); }
  requireThat(typeof url === 'string' && !address.username && !address.password && !address.search && !address.hash &&
    (address.protocol === 'https:' || (address.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(address.hostname))),
    'invalid', 'Use HTTPS without embedded credentials, query or fragment. HTTP is only allowed on loopback.');
  address.pathname = address.pathname.replace(/\/*$/, '/');
  requireThat(typeof username === 'string' && !/[:\r\n]/.test(username) && typeof includeExternal === 'boolean' &&
    typeof intervalMinutes === 'number' && Number.isInteger(intervalMinutes) && (intervalMinutes === 0 || (intervalMinutes >= 5 && intervalMinutes <= 1440)),
    'invalid', 'Check the username and sync interval (0 or 5–1440 minutes).');
  const keep = previous?.url === address.href && previous.username === username ? previous : undefined;
  const pw = password || keep?.password || '', phrase = passphrase || keep?.passphrase;
  requireThat(typeof pw === 'string' && Boolean(pw) === Boolean(username), 'invalid', 'Enter both the WebDAV username and password, or leave both empty.');
  requireThat(typeof phrase === 'string' && phrase.trim().length >= 10 && phrase !== pw, 'invalid', 'Use a separate encryption passphrase of at least 10 characters.');
  return { url: address.href, username, password: pw, passphrase: phrase, intervalMinutes, includeExternal };
}

// Credentials are sent only to the exact configured origin. Redirects are never followed.
class Transport {
  constructor(readonly config: DavConfig, readonly signal: AbortSignal) {}
  async call(method: string, name: string, accept: number[], options: { body?: Buffer; headers?: Record<string, string>; max?: number; retry?: boolean } = {}) {
    const headers: Record<string, string> = { ...options.headers };
    if (this.config.username) headers.authorization = 'Basic ' + Buffer.from(`${this.config.username}:${this.config.password}`).toString('base64');
    const url = this.config.url + 'rho-sync-v1/' + name;
    for (let attempt = 0; ; attempt++) {
      this.signal.throwIfAborted();
      try {
        const res = await fetch(url, { method, headers, redirect: 'manual', body: options.body && new Uint8Array(options.body),
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(60_000)]) });
        const { status } = res;
        const parts: Buffer[] = [];
        if (res.body && status === 200 && options.max) {
          let total = 0;
          for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
            total += part.byteLength;
            requireThat(total <= options.max, 'limit', 'WebDAV object exceeded the download size limit.');
            parts.push(Buffer.from(part));
          }
        } else await res.body?.cancel();
        if (accept.includes(status)) return { status, headers: res.headers, body: Buffer.concat(parts) };
        if (status === 412) throw new Fault('conflict', conflict);
        if (![408, 429, 500, 502, 503, 504].includes(status) || attempt >= 2 || options.retry === false)
          throw new Fault('unavailable', `WebDAV ${method} returned HTTP ${status}. Check the directory, access and available space.`);
      } catch (error) {
        if (error instanceof Fault) throw error;
        if (attempt >= 2 || options.retry === false || this.signal.aborted) throw new Fault('unavailable', 'WebDAV connection interrupted. Check the server and preview versions before retrying.');
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  async prepare() {
    for (const dir of ['', 'blocks/', 'versions/']) {
      const result = await this.call('MKCOL', dir, [201, 405]);
      if (result.status === 405) await this.call('PROPFIND', dir, [207], { headers: { depth: '0' } });
    }
  }
  // Some WebDAV gateways silently ignore conditional PUTs. Never risk replacing the
  // shared catalogue on such a server. Use only a newly created, empty test object.
  async probe() {
    const file = 'probe-' + randomBytes(16).toString('hex');
    const body = Buffer.from('rho');
    await this.call('PUT', file, [201], { body, headers: { 'if-none-match': '*' }, retry: false });
    try {
      const result = await this.call('GET', file, [200], { max: 32 });
      requireThat(result.body.equals(body) && strongEtag(result.headers), 'unavailable', 'WebDAV needs strong ETags and read-after-write access.');
      for (const headers of [{ 'if-none-match': '*' }, { 'if-match': '"rho-nonmatching"' }] as Record<string, string>[]) {
        await this.call('PUT', file, [412], { body, headers, retry: false });
      }
    } finally { await this.call('DELETE', file, [200, 204, 404]); }
  }
}
function strongEtag(headers: Headers) {
  const etag = headers.get('etag');
  return etag && /^"[^"\r\n]*"$/.test(etag) ? etag : undefined;
}

// Only a random salt, keyed object names and ciphertext leave this device. The
// authenticated index is published last. An incomplete transfer is never a version.
export class Remote {
  private constructor(private dav: Transport, private salt: string, private key: Buffer, private etag?: string) {}
  versions: Version[] = [];
  static async connect(config: DavConfig, signal: AbortSignal, write = false) {
    const dav = new Transport(config, signal);
    if (write) await dav.prepare();
    const head = await dav.call('GET', 'index.json', [200, 404], { max: maxIndex });
    const etag = strongEtag(head.headers);
    requireThat(head.status === 404 || etag, 'unavailable', 'WebDAV requires a strong ETag to protect concurrent edits.');
    let salt = randomBytes(16).toString('hex'), box = '';
    if (head.status === 200) {
      try { ({ salt, box } = JSON.parse(head.body.toString())); } catch { throw new Fault('storage', damaged); }
      requireThat(typeof salt === 'string' && /^[0-9a-f]{32}$/.test(salt) && typeof box === 'string' && box, 'storage', damaged);
    }
    const key = await new Promise<Buffer>((resolve, reject) => scrypt(config.passphrase, Buffer.from(salt, 'hex'), 64,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? reject(e) : resolve(k)));
    const remote = new Remote(dav, salt, key, etag);
    if (box) {
      const versions = remote.parse('index', Buffer.from(box, 'base64'));
      requireThat(Array.isArray(versions) && versions.every(v => v && validId(v.id) && typeof v.at === 'string' &&
        Number.isFinite(Date.parse(v.at)) && integer(v.files) && integer(v.bytes)), 'storage', damaged);
      remote.versions = versions;
    }
    if (write) await dav.probe();
    return remote;
  }
  private id(data: Buffer) { return createHmac('sha256', this.key.subarray(32)).update(data).digest('hex'); }
  private seal(name: string, data: Buffer) {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key.subarray(0, 32), nonce);
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), body]);
  }
  private open(name: string, data: Buffer) {
    try {
      const cipher = createDecipheriv('aes-256-gcm', this.key.subarray(0, 32), data.subarray(0, 12));
      cipher.setAAD(Buffer.from(name)); cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
    } catch { throw new Fault('storage', damaged); }
  }
  private parse(name: string, data: Buffer) {
    try { return JSON.parse(this.open(name, data).toString()); } catch { throw new Fault('storage', damaged); }
  }
  private previousTags = new Map<string, string>();
  readonly blockTags: Record<string, string> = Object.create(null);
  // Trust validators only from a previously authenticated manifest. File size alone
  // cannot distinguish an intact object from a damaged block of the same length.
  async loadValidators() {
    const last = this.versions[0];
    if (!last) return;
    const manifest = JSON.parse((await this.get(last.id, 'versions')).toString());
    for (const [id, tag] of Object.entries(manifest.blockTags ?? {})) {
      if (validId(id) && typeof tag === 'string') this.previousTags.set(id, tag);
    }
  }
  private remember(id: string, headers: Headers) {
    const tag = strongEtag(headers);
    if (tag && tag.length <= 256) this.blockTags[id] = tag;
  }
  async get(id: string, kind: 'blocks' | 'versions') {
    requireThat(validId(id), 'storage', damaged);
    const name = `${kind}/${id}`;
    const result = await this.dav.call('GET', name, [200], { max: (kind === 'blocks' ? chunkSize : maxManifest) + 28 });
    const data = this.open(name, result.body);
    requireThat(this.id(data) === id, 'storage', damaged);
    if (kind === 'blocks') this.remember(id, result.headers);
    return data;
  }
  uploaded = 0;
  private sent = new Set<string>();
  async put(data: Buffer, kind: 'blocks' | 'versions' = 'blocks') {
    const id = this.id(data), name = `${kind}/${id}`;
    if (this.sent.has(name)) return id;
    const previous = await this.dav.call('HEAD', name, [200, 404]);
    if (previous.status === 404) {
      const result = await this.dav.call('PUT', name, [201, 204, 412], { body: this.seal(name, data), headers: { 'if-none-match': '*' } });
      if (result.status === 412) await this.get(id, kind);
      else if (kind === 'blocks') {
        this.uploaded++;
        this.remember(id, result.headers);
        if (!this.blockTags[id]) await this.get(id, kind);
      }
    } else if (kind === 'blocks') {
      const tag = strongEtag(previous.headers);
      if (tag && this.previousTags.get(id) === tag && Number(previous.headers.get('content-length')) === data.length + 28)
        this.blockTags[id] = tag;
      else await this.get(id, kind);
    }
    this.sent.add(name);
    return id;
  }
  async publish(manifest: Buffer, files: number, bytes: number) {
    requireThat(manifest.length <= maxManifest, 'limit', 'The snapshot manifest exceeds 64 MiB. No new version was published.');
    const id = await this.put(manifest, 'versions');
    await this.get(id, 'versions');
    if (id === this.versions[0]?.id) return id;
    const versions = [{ id, files, bytes, at: new Date().toISOString() }, ...this.versions];
    const body = Buffer.from(JSON.stringify({ salt: this.salt, box: this.seal('index', Buffer.from(JSON.stringify(versions))).toString('base64') }));
    requireThat(body.length <= maxIndex, 'limit', 'The WebDAV version index reached 8 MiB. Select a new remote directory.');
    const headers: Record<string, string> = this.etag ? { 'if-match': this.etag } : { 'if-none-match': '*' };
    await this.dav.call('PUT', 'index.json', [200, 201, 204], { body, headers, retry: false });
    const verify = await this.dav.call('GET', 'index.json', [200], { max: maxIndex });
    requireThat(verify.body.equals(body), 'conflict', conflict);
    this.versions = versions;
    return id;
  }
}
