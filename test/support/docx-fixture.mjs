import { inflateRawSync } from 'node:zlib';
function crc32(data) { let crc = 0xffffffff; for (const byte of data) { crc ^= byte; for (let i=0; i<8; i++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
export function fixtureDocx() {
  const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<w:document xmlns:w="${ns}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="00000001"><w:r><w:t>Baseline citation text.</w:t></w:r><w:ins w:id="1" w:author="Reviewer" w:date="2026-12-22T00:00:00Z"><w:r><w:t> Preserved tracked insertion.</w:t></w:r></w:ins></w:p><w:p w14:paraId="00000002"><w:r><w:t>References</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
  };
  const parts=[], central=[]; let offset=0;
  for (const [name,value] of Object.entries(entries)) {
    const n=Buffer.from(name),b=Buffer.from(value),h=Buffer.alloc(30);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(crc32(b),14);h.writeUInt32LE(b.length,18);h.writeUInt32LE(b.length,22);h.writeUInt16LE(n.length,26);
    const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc32(b),16);c.writeUInt32LE(b.length,20);c.writeUInt32LE(b.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);parts.push(h,n,b);central.push(c,n);offset+=h.length+n.length+b.length;
  }
  const dir=Buffer.concat(central),e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50);e.writeUInt16LE(3,8);e.writeUInt16LE(3,10);e.writeUInt32LE(dir.length,12);e.writeUInt32LE(offset,16);return Buffer.concat([...parts,dir,e]);
}
export function readDocxZip(bytes) {
  const b=Buffer.from(bytes),files={};let at=b.length-22;while(at>=0&&b.readUInt32LE(at)!==0x06054b50)at--;if(at<0)throw new Error('Missing ZIP directory');
  let pos=b.readUInt32LE(at+16);const total=b.readUInt16LE(at+10);
  for(let i=0;i<total;i++){if(b.readUInt32LE(pos)!==0x02014b50)throw new Error('Invalid ZIP');const size=b.readUInt32LE(pos+20),nameLen=b.readUInt16LE(pos+28),extra=b.readUInt16LE(pos+30),comment=b.readUInt16LE(pos+32),local=b.readUInt32LE(pos+42),method=b.readUInt16LE(pos+10);const name=b.subarray(pos+46,pos+46+nameLen).toString();const start=local+30+b.readUInt16LE(local+26)+b.readUInt16LE(local+28);const data=b.subarray(start,start+size);files[name]=(method===8?inflateRawSync(data):data).toString('utf8');pos+=46+nameLen+extra+comment;}
  return files;
}
