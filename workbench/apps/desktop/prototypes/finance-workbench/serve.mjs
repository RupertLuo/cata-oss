import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Read-only preview server. Serves the prototype and its specific existing Cata UI dependencies.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const entry = '/prototypes/finance-workbench/index.html';
const allowed = [
  '/prototypes/finance-workbench/', '/src/styles/tokens.css', '/src/styles/base.css',
  '/src/assets/fonts/', '/src/assets/brand/catalyst-mark.svg',
  '/src/features/shell/NavigationRail.css', '/src/ui/components/actions/CatalystActions.css',
];
const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.woff2':'font/woff2' };
const server = createServer(async (req,res) => {
  try {
    if(req.method!=='GET'&&req.method!=='HEAD') {res.writeHead(405);res.end();return;}
    const path = new URL(req.url,'http://127.0.0.1').pathname;
    if(path==='/') {res.writeHead(302,{Location:entry});res.end();return;}
    if(!allowed.some(p=>p.endsWith('/')?path.startsWith(p):path===p)||!mime[extname(path)]) throw new Error('Not served');
    const file = await realpath(resolve(root,'.'+decodeURIComponent(path)));
    if(!file.startsWith(root+sep)) throw new Error('Outside preview');
    const data = await readFile(file);
    res.writeHead(200,{'Content-Type':mime[extname(file)],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(req.method==='HEAD'?undefined:data);
  } catch {res.writeHead(404);res.end('Not found');}
});
server.listen(Number(process.env.PORT||8765),'127.0.0.1',()=>console.log(`Cata finance prototype: http://127.0.0.1:${server.address().port}${entry}`));
