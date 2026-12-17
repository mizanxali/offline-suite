import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const dist = 'clients/web/dist/';
const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile() && d.name !== 'sw.js')
  .map((d) => relative(dist, join(d.parentPath, d.name)))
  .sort();
if (!files.some((f) => f.endsWith('.wasm'))) throw Error('Missing engine WASM');
const hash = createHash('sha256');
for (const file of files) hash.update(file).update(readFileSync(dist + file));
const id = 'offline-suite-' + hash.digest('hex').slice(0, 16);
writeFileSync(
  dist + 'sw.js',
  `
const id='${id}', assets=${JSON.stringify(files.map((f) => '/' + f))};
self.addEventListener('install',e=>e.waitUntil(caches.open(id).then(cache=>cache.addAll(assets))));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
 for(const key of await caches.keys())if(key.startsWith('offline-suite-')&&key!==id)await caches.delete(key);
 await self.clients.claim();
})()));
self.addEventListener('fetch',e=>{
 const url=new URL(e.request.url);
 if(e.request.method!=='GET'||url.origin!==location.origin)return;
 const key=url.pathname==='/'?'/index.html':url.pathname;
 if(assets.includes(key))e.respondWith(caches.open(id).then(cache=>cache.match(key)).then(hit=>hit||fetch(e.request)));
});
`,
);
