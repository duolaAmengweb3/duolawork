import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(root,'dist/site');
fs.mkdirSync(path.join(output,'assets'),{recursive:true});
for(const name of ['index.html','site.css','site.js'])fs.copyFileSync(path.join(root,'docs/site',name),path.join(output,name));
const files={
  'brand/duolawork-app-primary.svg':'app.svg',
  'duolawork-4.2-workbench-zh.png':'workbench-zh.png',
  'duolawork-4.2-workbench-en.png':'workbench-en.png',
  'duolawork-social-preview.png':'social-preview.png',
  'demo/main-workmate-demo.mp4':'main-workmate-demo.mp4',
  'demo/demo-poster.png':'demo-poster.png',
  'demo/workmate.gif':'workmate.gif',
  'demo/workmate-poster.png':'workmate-poster.png',
  'demo/space-poster.png':'space-poster.png',
  'demo/space.gif':'space.gif',
  'site-art/bento-router.jpg':'bento-router.jpg',
  'site-art/bento-vault.jpg':'bento-vault.jpg',
  'site-art/bento-workmate.jpg':'bento-workmate.jpg'
};
for(const [source,target]of Object.entries(files))fs.copyFileSync(path.join(root,'docs/assets',source),path.join(output,'assets',target));
fs.writeFileSync(path.join(output,'.nojekyll'),'');
fs.writeFileSync(path.join(output,'robots.txt'),'User-agent: *\nAllow: /\nSitemap: https://duolaamengweb3.github.io/duolawork/sitemap.xml\n');
fs.writeFileSync(path.join(output,'sitemap.xml'),'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://duolaamengweb3.github.io/duolawork/</loc></url></urlset>\n');
console.log('Static site built: dist/site');
