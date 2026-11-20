import { chromium } from '../.runtime/browser/node_modules/playwright/index.mjs';
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const page=await browser.newPage({viewport:{width:1360,height:950}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
try {
 const log=await readFile('.runtime/dsh-web.log','utf8');
 const url=log.split(/\s+/).find(s=>s.startsWith('http://127.0.0.1:3188/'));
 if(!url)throw new Error('No isolated bootstrap URL in own process log');
 await page.goto(url);await page.waitForTimeout(1200);
 if(await page.getByRole('button',{name:'Continue',exact:true}).count())await page.getByRole('button',{name:'Continue',exact:true}).click();
 await mkdir('evidence',{recursive:true});
 console.log('URL after authentication',page.url().split('?')[0]);
 console.log('buttons',await page.locator('button').allTextContents());
 console.log('body', (await page.locator('body').innerText()).slice(0,2500));
 await page.keyboard.press('Escape');
 await page.getByRole('button',{name:'Copilot',exact:true}).click();
 await page.waitForTimeout(1200);
 console.log('panel',await page.locator('body').innerText());
 await page.screenshot({path:'evidence/dsh-initial.png',fullPage:true});
 await writeFile('.runtime/browser-state.json',JSON.stringify(await page.context().storageState()));
 console.log('page errors',errors);
}finally{await browser.close();}
