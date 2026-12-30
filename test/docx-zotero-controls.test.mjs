import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { RhoService } from '../dist/server.js';
import { ZoteroDocuments } from '../dist/zotero-documents.js';
import { CheckedClient } from './checked-client.mjs';
import { fixtureDocx, readDocxZip } from './support/docx-fixture.mjs';

// Scripted native peer; real Rho HTTP routes, React controls and SuperDoc engine.
// This test is deliberately separate from a real desktop Zotero chooser check.
test('DOCX citation controls use scoped Rho routes, save/reopen structured fields, refresh/style and rollback failed operations', { timeout: 180000 }, async t => {
  const root=await fs.mkdtemp(path.join(tmpdir(),'rho-docx-citations-ui-'));
  const service=await new RhoService({root,stateDir:path.join(root,'.state'),plugins:['documents','files'],coreBinary:'/missing',rscript:'/missing',example:false}).start();
  t.after(async()=>{await service.close();assert.equal(path.dirname(path.resolve(root)),path.resolve(tmpdir()));await fs.rm(root,{recursive:true,force:true});});
  const operator=new CheckedClient({url:service.url,token:service.adminToken});
  const project=await operator.call('project.create',{name:'Citation QA'});
  await fs.writeFile(path.join(project.root,'draft.docx'),fixtureDocx());
  let flow, serial=0, style='author-date', fail=false; const commands=[];
  function* script(command,id){
    const req=(name,...args)=>({command:name,arguments:name.startsWith('Application.')?args:[id,...args]});
    yield req('Application.getActiveDocument'); yield req('Document.getDocumentData');
    if(command==='setDocPrefs')style='numeric';
    yield req('Document.setDocumentData',`<data data-version="3"><style id="${style}"/></data>`);
    const fields=yield req('Document.getFields','Http');
    if(command==='refresh'||command==='setDocPrefs'){
      for(const f of fields.filter(f=>f.code.startsWith('ITEM'))){yield req('Field.setText',f.id,style==='numeric'?'[1]':'(Smith, 2020)',true);if(fail){fail=false;yield req('Field.unsupportedFixture',f.id);return yield req('Document.complete');}}
    }else{
      let field=command==='addEditCitation'?(yield req('Document.cursorInField','Http')):fields.find(f=>f.code.startsWith('BIBL'));
      field ||= yield req('Document.insertField','Http',0);
      if(command==='addEditBibliography'){
        yield req('Field.setCode',field.id,'BIBL {} CSL_BIBLIOGRAPHY');
        yield req('Field.setText',field.id,'<div>Smith. <i>First article.</i> 2020.</div><div>Jones. Second article. 2021.</div>',true);
      }else{
        serial++;yield req('Field.setCode',field.id,'ITEM CSL_CITATION '+JSON.stringify({citationID:'qa-'+serial,citationItems:[{id:1,uris:['http://zotero.org/users/local/test/items/TEST1234'],itemData:{id:1,title:'Test article',type:'article-journal'}}]}));
        yield req('Field.setText',field.id,style==='numeric'?'[1]':`(<i>Smith</i>, 2020${serial>1?'a':''})`,true);
      }
    }
    yield req('Document.cleanup');yield req('Document.complete');
  }
  service.zoteroDocuments.close();
  service.zoteroDocuments=new ZoteroDocuments(async(url,options)=>{
    const body=JSON.parse(options.body);
    if(url.endsWith('execCommand')){commands.push(body.command);flow=script(body.command,body.docId);return Response.json(flow.next().value);}
    return Response.json(flow.next(body).value??{command:'Document.complete',arguments:[]});
  });
  // No live reload: a concurrent contract check must not reset the in-memory
  // draft or leave a restarted server listening after fixture teardown.
  const vite=await createServer({root:process.cwd(),cacheDir:'node_modules/.vite-docx-controls',
    server:{port:0,watch:null,hmr:false,proxy:{'/api':{target:service.url,changeOrigin:true,headers:{origin:service.url}}}},plugins:[{name:'docx-controls-fixture',configureServer(s){s.middlewares.use('/citation-controls',async(_,res)=>{res.setHeader('content-type','text/html');res.end(await s.transformIndexHtml('/citation-controls',`<html lang="en"><style>html,body,#root{margin:0;height:100%;font-family:Arial}*{box-sizing:border-box}button{cursor:pointer}</style><div id="root"></div><script type="module">
import React from 'react';import{createRoot}from'react-dom/client';import{DocxEditor}from'/web/docx-editor.tsx';import{BrowserClient}from'/src/browser.ts';
const root=createRoot(document.getElementById('root')),client=new BrowserClient({url:location.origin,token:${JSON.stringify(service.adminToken)}});
window.showDraft=visible=>root.render(visible?React.createElement(DocxEditor,{client,projectId:${JSON.stringify(project.id)},path:'draft.docx'}):null);
window.showDraft(true);
</script></html>`));});}}]});
  await vite.listen();t.after(()=>vite.close());
  const browser=await chromium.launch({headless:true,...(process.env.RHO_UI_CHROME?{executablePath:process.env.RHO_UI_CHROME}:{channel:process.platform==='win32'?'msedge':'chrome'})});t.after(()=>browser.close());
  const page=await browser.newPage({locale: 'en-US', viewport:{width:1500,height:1000}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(vite.resolvedUrls.local[0]+'citation-controls');
  const button=name=>page.getByRole('button',{name,exact:true}).first();
  const cite=button('Zotero Citations'), panel=page.locator('.rho-docx-citations');
  const success=async()=>{
    await page.getByText('Zotero citations updated in the current draft.',{exact:false}).waitFor({timeout:20000});
    assert.equal(await cite.getAttribute('aria-expanded'),'false');
    assert.equal(await panel.isVisible(),false);
  };
  await cite.waitFor({state:'visible',timeout:60000});
  const editor=page.getByRole('textbox',{name:'Document editor',exact:true}).first();await editor.waitFor({state:'attached',timeout:15000});
  const body=page.locator('.rho-docx-scroll'), bounds=await body.boundingBox();
  assert.equal(await panel.isVisible(),false);
  assert.equal(await page.locator('.rho-docx-review-status').isVisible(),false);
  await cite.focus();await page.keyboard.press('Enter');
  await panel.locator('button:focus').waitFor();
  assert.equal(await panel.locator('details').evaluate(el=>el.open),false);
  await panel.locator('summary').click();
  assert.equal(await panel.locator('p').first().isVisible(),true);
  assert.deepEqual(await body.boundingBox(),bounds,'even expanded help does not resize or shift the document');
  await page.keyboard.press('Escape');
  assert.equal(await cite.evaluate(el=>el===document.activeElement),true);
  assert.equal(await panel.isVisible(),false);
  await cite.click();await body.click({position:{x:8,y:200}});
  assert.equal(await panel.isVisible(),false);
  await cite.click();await body.hover({position:{x:8,y:200}});await page.mouse.wheel(0,60);
  await panel.waitFor({state:'hidden'});
  await editor.focus();await page.keyboard.press('Control+Home');await page.keyboard.press('ArrowRight');
  await cite.click();
  const start=Promise.withResolvers();
  await page.route('**/api/rho/zotero-document/start',async route=>{await start.promise;await route.continue();},{times:1});
  try {
    await button('Add / edit citation').click();
    await button('Cancel Zotero operation').waitFor();
    assert.equal(await panel.isVisible(),false);
    assert.deepEqual(await body.boundingBox(),bounds);
  } finally { start.resolve(); }
  await success();
  assert.deepEqual(await body.boundingBox(),bounds,'the transient success notice is out of flow');
  await page.locator('.rho-docx-message').waitFor({state:'hidden',timeout:8000});
  assert.equal(await page.locator('.rho-docx-dirty').isVisible(),true);
  await cite.click();
  await page.locator('.rho-docx-citations ul button').first().waitFor();
  assert.equal(await page.locator('.rho-docx-citations ul li').count(),1);
  await page.locator('.rho-docx-citations ul button').first().click();
  await success();
  await cite.click();
  await panel.locator('ul button').first().waitFor();
  assert.equal(await page.locator('.rho-docx-citations ul li').count(),1,'explicit edit updates the same field');
  await editor.focus();await page.keyboard.press('Control+End');
  assert.equal(await panel.isVisible(),false);
  await cite.click();
  await page.getByRole('button',{name:'Bibliography',exact:true}).click();
  await success();
  await cite.click();
  await page.getByRole('button',{name:'Citation style',exact:true}).click();
  await success();
  await cite.click();
  await page.getByRole('button',{name:'Refresh citations',exact:true}).click();
  await success();
  // Commit the first save but lose the acknowledgement in transit. Retrying
  // must replay the identical changeId, precondition, content digest and bytes.
  const saves=[];
  await page.route(/\/api\/rho\/docx\/save\?/,async route=>{
    const request=route.request();
    saves.push({url:request.url(),bytes:request.postDataBuffer()});
    if(saves.length===1){
      const response=await route.fetch();
      assert.equal(response.ok(),true);
      return route.abort('failed');
    }
    return route.continue();
  });
  const protectedDraft=()=>page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
  await page.getByRole('button',{name:'Save',exact:true}).click();
  await button('Retry save').waitFor();
  assert.equal(await page.locator('.rho-docx-frame').evaluate(frame=>frame.inert),true);
  await button('Review list').click();
  await button('Accept').waitFor();
  await page.getByRole('alert').filter({hasText:'Editing paused'}).waitFor();
  await cite.click();
  for(const name of ['Direct edit (untracked)','Track changes (automatic)','Accept','Reject','Refresh citations']){
    assert.equal(await button(name).isDisabled(),true,name);
  }
  const download=page.waitForEvent('download');
  await button('Download copy').click();
  assert.deepEqual(await fs.readFile(await (await download).path()),saves[0].bytes);
  page.once('dialog',dialog=>dialog.dismiss());
  await button('Reopen').click();
  await button('Retry save').waitFor();
  await page.evaluate(()=>window.showDraft(false));
  await page.locator('.rho-docx').waitFor({state:'detached'});
  assert.equal(await protectedDraft(),true,'the detached pending draft still guards unload');
  await page.evaluate(()=>window.showDraft(true));
  await button('Retry save').waitFor();
  await page.waitForResponse(response=>response.url().endsWith('/api/rho/docx/status'));
  assert.equal(await button('Retry save').isEnabled(),true,'our committed bytes are not an external change');
  const replay=page.waitForResponse(response=>response.url().includes('/api/rho/docx/save?'));
  await button('Retry save').click();
  await page.getByText('Saved. Previous version retained.',{exact:true}).waitFor({timeout:30000});
  assert.equal((await (await replay).json()).value.idempotent,true);
  assert.equal(saves.length,2);assert.deepEqual(saves[1],saves[0]);
  assert.equal(await protectedDraft(),false);
  assert.equal(await page.locator('.rho-docx-frame').evaluate(frame=>frame.inert),false);
  assert.equal(await button('Direct edit (untracked)').isEnabled(),true);
  await cite.click();
  const saved=readDocxZip(await fs.readFile(path.join(project.root,'draft.docx')));
  assert.match(saved['word/document.xml'],/ZOTERO_ITEM CSL_CITATION/);assert.match(saved['word/document.xml'],/ZOTERO_BIBL/);assert.match(saved['word/document.xml'],/\[1\]/);assert.match(saved['word/document.xml'],/Second article/);assert.match(saved['word/document.xml'],/<w:br\b/);assert.match(saved['word/document.xml'],/w:ins/);
  fail=true;await page.getByRole('button',{name:'Refresh citations',exact:true}).click();await page.getByText('Unsupported Zotero document command:',{exact:false}).waitFor({timeout:30000});
  assert.equal(await page.getByRole('button',{name:'Save',exact:true}).isDisabled(),true,'failed grouped operation leaves the clean draft clean');
  await page.reload();await cite.waitFor({state:'visible',timeout:60000});await cite.click();await page.locator('.rho-docx-citations ul button').first().waitFor({timeout:30000});
  await page.locator('.rho-docx-citations ul button').first().waitFor();
  assert.equal(await page.locator('.rho-docx-citations ul li').count(),1);assert.match(await page.locator('.rho-docx-citations ul').innerText(),/\[1\]/);
  if(process.env.RHO_ZOTERO_QA_DIR)await page.screenshot({path:path.join(process.env.RHO_ZOTERO_QA_DIR,'controls.png'),fullPage:true});
  await page.setViewportSize({width:390,height:780});
  await panel.locator('summary').click();
  assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth),true);
  if(process.env.RHO_ZOTERO_QA_DIR)await page.screenshot({path:path.join(process.env.RHO_ZOTERO_QA_DIR,'controls-narrow.png')});
  await page.keyboard.press('Escape');
  await editor.focus();await page.keyboard.press('Control+Home');await cite.click();
  await page.keyboard.type('Typed');
  await panel.waitFor({state:'hidden'});
  await page.locator('.rho-docx-dirty').waitFor();
  assert.equal(await page.locator('.rho-docx-frame').getAttribute('data-mode'),'suggesting');
  await button('Review list').click();
  await page.locator('.rho-docx-revisions .rho-docx-inserted').filter({hasText:'Typed'}).waitFor();
  await fs.writeFile(path.join(project.root,'draft.docx'),fixtureDocx());
  const conflict=page.getByRole('alert').filter({hasText:'This file changed on disk'});
  await conflict.waitFor();
  await page.waitForResponse(response=>response.url().endsWith('/api/rho/docx/status'));
  assert.equal(await conflict.isVisible(),true,'a conflict survives the notice timeout');
  assert.equal(await button('Save').isDisabled(),true);
  assert.equal(await protectedDraft(),true);
  assert.deepEqual(errors,[]);assert.deepEqual(commands,['addEditCitation','addEditCitation','addEditBibliography','setDocPrefs','refresh','refresh']);
});
