import {readFile} from 'node:fs/promises';
const log=await readFile('.runtime/dsh-web.log','utf8');
console.log(log.split('\n').filter(l=>!/token=|auth|credential/i.test(l)).slice(-45).join('\n'));
