import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import { fixtureDocx, readDocxZip } from './support/docx-fixture.mjs';

test('real SuperDoc Zotero fields retain typography, preferences, revisions and grouped undo across DOCX reopen', { timeout: 120000 }, async t => {
  const bytes = fixtureDocx();
  // A contract build can rewrite dist/ while the editor is open. A test fixture
  // should keep the same server and document, never hot-reload in mid-operation.
  const server = await createServer({ root: process.cwd(), cacheDir: 'node_modules/.vite-docx-fields',
    server: { port: 0, watch: null, hmr: false }, plugins: [{ name: 'docx-zotero-fixture', configureServer(s) {
    s.middlewares.use('/zotero-fixture', async (_, res) => { res.setHeader('content-type', 'text/html'); res.end(await s.transformIndexHtml('/zotero-fixture', `<div id="editor"></div><script type="module">
      import {SuperDoc} from '/node_modules/superdoc/dist/url/superdoc.es.js'; import '/node_modules/superdoc/dist/style.css';
      import {ZoteroDocxAdapter,citationText,fieldSpans} from '/web/docx-zotero.ts'; window.Adapter=ZoteroDocxAdapter;window.citationText=citationText;window.fieldSpans=fieldSpans;
      const b=Uint8Array.from(atob('${bytes.toString('base64')}'),c=>c.charCodeAt(0));
      window.sd=new SuperDoc({selector:'#editor',document:new File([b],'test.docx'),documentMode:'suggesting',telemetry:{enabled:false},onReady:()=>window.ready=true,onException:e=>window.err=String(e)});
      </script>`)); });
  } }] });
  await server.listen(); t.after(() => server.close());
  const options = process.env.RHO_UI_CHROME ? { executablePath: process.env.RHO_UI_CHROME } : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' };
  const browser = await chromium.launch({ headless: true, ...options }); t.after(() => browser.close());
  const page = await browser.newPage(); await page.goto(server.resolvedUrls.local[0] + 'zotero-fixture');
  await page.waitForFunction(() => window.ready || window.err, undefined, { timeout: 60000 });
  const out = await page.evaluate(async () => {
    if (window.err) throw new Error(window.err);
    const d=sd.activeEditor.doc, result={}, cursor={empty:true,target:{kind:'text',segments:[{blockId:'00000001',range:{start:9,end:9}}]}};
    const a=new Adapter(sd,cursor);await a.begin();result.app=await a.call({command:'Application.getActiveDocument',arguments:[]});
    const call=(cmd,...args)=>a.call({command:cmd,arguments:[a.docId,...args]});
    const f=await call('Document.insertField','Http',0);
    await call('Field.setCode',f.id,'ITEM CSL_CITATION {"citationID":"QA","citationItems":[{"id":1,"uris":["http://zotero.org/users/local/test/items/TEST1234"],"itemData":{"id":1,"title":"Test article","type":"article-journal"}}]}');
    await call('Field.setText',f.id,'(<i>Smith</i>, 2020)',true);
    // A second managed field in the same paragraph exercises ordinal reindexing after the first field is replaced.
    a.cursor={empty:true,target:{kind:'text',segments:[{blockId:'00000001',range:{start:31,end:31}}]}};
    const g=await call('Document.insertField','Http',0);
    await call('Field.setCode',g.id,'ITEM CSL_CITATION {"citationID":"QA2","citationItems":[{"id":2,"itemData":{"title":"Second article","type":"article-journal"}}]}');
    await call('Field.setText',g.id,'(<i>Jones</i>, 2021)',true);
    await call('Document.setDocumentData','<data data-version="3"><style id="http://www.zotero.org/styles/apa"/></data>');
    result.fields=await call('Document.getFields','Http'); result.multiple=result.fields.map(x=>x.text); await a.finish(true);result.undoDepth=(await d.history.get()).undoDepth;
    const blob=await sd.export({exportType:['docx'],triggerDownload:false,isFinalDoc:false,commentsType:'external'});result.bytes=Array.from(new Uint8Array(await blob.arrayBuffer()));
    await sd.replaceDocument(new File([blob],'reopened.docx'));
    const b=new Adapter(sd,cursor);await b.begin();result.docId=b.docId;result.data=await b.call({command:'Document.getDocumentData',arguments:[b.docId]});
    const bf=(await b.call({command:'Document.getFields',arguments:[b.docId,'Http']}))[0];
    await b.call({command:'Field.setText',arguments:[b.docId,bf.id,'[1]',true]});result.updated=(await d.fields.list({})).items[0].resolvedText;
    await b.finish(false);result.rollback=(await d.fields.list({})).items[0].resolvedText;
    result.finalText=await d.getText({});
    result.html=citationText('<script>bad()</script><i>Safe</i><img src=x onerror="alert(1)"><sup>2</sup><div>Next</div>');
    const trackedXml='<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:ins><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>pending</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:ins></w:p>';
    const nestedXml='<w:p xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>x</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
    result.guards={tracked:fieldSpans(trackedXml)[0].tracked,nested:fieldSpans(nestedXml)[1].nested};
    return result;
  });
  if (process.env.RHO_ZOTERO_QA_DIR) await fs.writeFile(process.env.RHO_ZOTERO_QA_DIR+'/browser-debug.json',JSON.stringify({...out,bytes:out.bytes.length},null,2));
  assert.equal(out.app.supportedNotes.length,0);assert.equal(out.app.processorName,'Rho DOCX');assert.equal(out.fields.length,2);
  assert.deepEqual(out.multiple,['(Smith, 2020)','(Jones, 2021)']);assert.equal(out.undoDepth,1);assert.equal(out.docId,out.app.documentID);
  assert.match(out.data,/styles\/apa/);assert.equal(out.updated,'[1]');assert.equal(out.rollback,'(Smith, 2020)');assert.match(out.finalText,/Preserved tracked insertion/);
  assert.equal(out.html.text,'Safe2\nNext');assert.equal(out.html.runs[1].inline.vertAlign,'superscript');assert.deepEqual(out.guards,{tracked:true,nested:true});
  const files=readDocxZip(out.bytes);assert.match(files['word/document.xml'],/ADDIN ZOTERO_ITEM CSL_CITATION/);assert.match(files['word/document.xml'],/w:ins/);assert.match(files['word/document.xml'],/Reviewer/);assert.match(files['word/document.xml'],/<w:i\b/);assert.match(files['customXml/item1.xml'],/urn:rho:zotero-document:1/);
  if(process.env.RHO_ZOTERO_QA_DIR){await fs.mkdir(process.env.RHO_ZOTERO_QA_DIR,{recursive:true});await fs.writeFile(process.env.RHO_ZOTERO_QA_DIR+'/structured-citations.docx',Buffer.from(out.bytes));await fs.writeFile(process.env.RHO_ZOTERO_QA_DIR+'/browser-evidence.json',JSON.stringify({...out,bytes:out.bytes.length},null,2));await page.screenshot({path:process.env.RHO_ZOTERO_QA_DIR+'/editor.png',fullPage:true});}
});
