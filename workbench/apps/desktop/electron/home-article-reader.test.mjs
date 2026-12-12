import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validArticleUrl, allowedResource, createHomeArticleReader } from './home-article-reader.mjs';
test('public article capability rejects arbitrary navigation and local resources',()=>{
  assert.ok(validArticleUrl('https://mp.weixin.qq.com/s/abc'));
  assert.ok(validArticleUrl('https://mp.weixin.qq.com/s?__biz=abc'));
  for(const url of ['http://mp.weixin.qq.com/s/a','https://mp.weixin.qq.com.evil.test/s/a','https://mp.weixin.qq.com:444/s/a','file:///tmp/a','https://127.0.0.1/s/a','https://secret@mp.weixin.qq.com/s/a','https://mp.weixin.qq.com/cgi-bin/login'])assert.equal(validArticleUrl(url),false);
  assert.ok(allowedResource('https://mmbiz.qpic.cn/image.jpg'));
  assert.equal(allowedResource('http://localhost/image'),false);
  assert.equal(allowedResource('https://other.example/track'),false);
});
test('reader rejects verification material, destroys windows and admits no popups',async()=>{
  const windows=[];let scriptResult=null;
  const partition={setPermissionRequestHandler(){},setPermissionCheckHandler(){},on(){},webRequest:{onBeforeRequest(){}}};
  class Window {
    constructor(options){this.options=options;this.destroyed=false;windows.push(this);this.webContents={setWindowOpenHandler:fn=>{assert.deepEqual(fn(),{action:'deny'});},on(){},getURL:()=>this.url,executeJavaScript:async()=>scriptResult};}
    async loadURL(url){this.url=url;}isDestroyed(){return this.destroyed;}destroy(){this.destroyed=true;}
  }
  const reader=createHomeArticleReader({BrowserWindow:Window,session:{fromPartition:()=>partition}});
  assert.equal((await reader.read({url:'https://mp.weixin.qq.com/s/a'})).ok,false);
  assert.ok(windows[0].destroyed);assert.equal(windows[0].options.show,false);
  scriptResult={text:'Article content',imageUrl:'https://mmbiz.qpic.cn/a.jpg'};
  assert.equal((await reader.read({url:'https://mp.weixin.qq.com/s/a'})).ok,true);
  assert.ok(windows[1].destroyed);
  reader.stop();assert.equal((await reader.read({url:'https://mp.weixin.qq.com/s/a'})).ok,false);
});
