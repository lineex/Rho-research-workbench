"""Independent DAV interoperability check. Run with WsgiDAV, cheroot and Node on PATH."""
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from cheroot.wsgi import Server
from wsgidav.wsgidav_app import WsgiDAVApp


def main():
    with tempfile.TemporaryDirectory(prefix="rho-dav-roundtrip-") as base:
        root = Path(base).resolve()
        remote = root / "remote"
        remote.mkdir()
        app = WsgiDAVApp({
            "provider_mapping": {"/": str(remote)},
            "simple_dc": {"user_mapping": {"*": True}},
            "verbose": 1,
        })
        server = Server(("127.0.0.1", 0), app)
        server.prepare()
        thread = threading.Thread(target=server.serve, daemon=True)
        thread.start()
        try:
            subprocess.run(
                ["node", "--input-type=module", "-"],
                cwd=Path(__file__).resolve().parents[2],
                env=dict(os.environ, DAV_TEST=str(root), DAV_PORT=str(server.bind_addr[1])),
                timeout=120, check=True, input=CHECK.encode(),
            )
        finally:
            server.stop()
            thread.join(timeout=5)


CHECK = r"""
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebdavSync } from './dist/webdav.js';
const config = { url: `http://127.0.0.1:${process.env.DAV_PORT}/`, username: '', password: '',
  passphrase: randomBytes(32).toString('hex'), intervalMinutes: 0, includeExternal: false };
async function create(profile) {
  const directory = path.join(process.env.DAV_TEST, profile);
  const root = path.join(process.env.DAV_TEST, profile + '-projects');
  const folder = path.join(root, '中文项目');
  await fs.mkdir(directory); await fs.mkdir(folder, {recursive:true});
  const projects = [{id: '0123456789abcdef', name:'中文项目', root:folder}];
  const dav = new WebdavSync({root, directory, projects});
  await dav.start();
  await dav.run('save', config);
  return {dav, folder};
}
const {dav, folder} = await create('writer');
const file = path.join(folder,'研究稿.txt');
const payload = randomBytes(4194304 + 11);
await fs.writeFile(file,payload);
const first = (await dav.run('sync',{})).last;
const second = (await dav.run('sync',{})).last;
assert.equal(second.uploaded,0);
assert.equal(first.version,second.version);
await fs.writeFile(file,'revision 2');
const third = (await dav.run('sync',{})).last;
assert.equal(third.uploaded,1);
await dav.close();
const {dav: reader} = await create('reader');
const versions = (await reader.run('preview',{})).versions;
assert.deepEqual(versions.map(v=>v.id),[third.version,first.version]);
const copy = (await reader.run('restore',{id:first.version})).last;
const [item] = JSON.parse(await fs.readFile(path.join(copy.folder,'projects.json'),'utf8'));
const restored = await fs.readFile(path.join(copy.folder,item.folder,'研究稿.txt'));
assert.deepEqual(restored,payload);
assert.equal(await fs.readFile(file,'utf8'),'revision 2');
await reader.close();
console.log(JSON.stringify({versions:versions.length,uploaded:[first,second,third].map(v=>v.uploaded),
  restoredBytes:restored.length,byteMatch:true,originalIntact:true}));
"""

if __name__ == "__main__":
    main()
