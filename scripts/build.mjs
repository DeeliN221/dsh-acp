import { readFile, writeFile, mkdir } from 'node:fs/promises';
await mkdir(new URL('../dist/',import.meta.url),{recursive:true});
const js=await readFile(new URL('../src/mainchat-client.js',import.meta.url),'utf8');
const css=await readFile(new URL('../src/client.css',import.meta.url),'utf8');
await writeFile(new URL('../dist/client.js',import.meta.url),js.replace('__CSS__',JSON.stringify(css)));
