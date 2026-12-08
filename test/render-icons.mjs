// Laver PNG-ikoner ud fra icons/icon.svg med appens egen skrifttype.
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
const dir = new URL('../app/', import.meta.url).pathname;
const svg = await readFile(dir + 'icons/icon.svg', 'utf8');
const font = (await readFile(dir + 'fonts/archivo-latin-wdth.woff2')).toString('base64');
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const size of [180, 192, 512]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>@font-face{font-family:Archivo;src:url(data:font/woff2;base64,${font}) format('woff2');font-weight:100 900;font-stretch:62% 125%}html,body{margin:0}svg{width:${size}px;height:${size}px;display:block}</style>${svg}`);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: dir + (size === 180 ? 'icons/apple-touch-icon.png' : `icons/icon-${size}.png`) });
  await page.close();
}
await browser.close();
console.log('ikoner lavet');
