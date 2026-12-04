import {build} from 'esbuild';
import {readFile,writeFile,cp} from 'node:fs/promises';
await build({entryPoints:['src/app.mjs'],outdir:'assets',entryNames:'audit-app',chunkNames:'audit-[name]-[hash]',bundle:true,splitting:true,minify:true,format:'esm',target:'es2022',loader:{'.hdr':'file'},assetNames:'[name]-[hash]',legalComments:'linked'});
await cp('src/studio-small-09-1k.hdr','assets/studio-small-09-1k.hdr');
const html=await readFile('src/index.html','utf8');await writeFile('index.html',html);
console.log('Audit frontend built');
