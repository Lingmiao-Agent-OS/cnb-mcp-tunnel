import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
const html=await fs.readFile(new URL('./gateway-admin.html',import.meta.url),'utf8');
const js=await fs.readFile(new URL('./gateway-admin.js',import.meta.url),'utf8');
assert(!/\b(?:alert|confirm|prompt|reportValidity)\s*\(/.test(js),'Do not use browser-native message boxes or validation bubbles');
assert(!/\b(?:window|globalThis)\s*\[\s*['"](?:alert|confirm|prompt)['"]\s*\]/.test(js),'Do not use indirect native message boxes');
for(const form of html.matchAll(/<form\b[^>]*>/gi))assert(/\bnovalidate\b/i.test(form[0]),'All admin forms must use custom validation');
assert(!/<[^>]+\s+title\s*=/i.test(html),'Use custom application tooltip, not title attribute');
for(const id of ['confirm-dialog','confirm-submit','confirm-cancel','toast','dismiss-toast'])assert(html.includes('id="'+id+'"'),id+' missing');
const login=html.match(/<form\b[^>]*id="login-form"[^>]*>[\s\S]*?<\/form>/)?.[0];
assert(login&&/\bmethod="post"/.test(login),'Login must never fall back to native GET');
assert(!/\bname\s*=/.test(login),'Login fields must not be natively serializable');
for(const id of ['admin-user','admin-token','toggle-password','login']){
  const tag=login.match(new RegExp('<(?:input|button)\\b[^>]*id="'+id+'"[^>]*>'))?.[0];
  assert(tag&&/\bdisabled\b/.test(tag),id+' must be disabled until JS is initialized');
}
assert(html.includes('<!-- GATEWAY_ADMIN_SCRIPT -->')&&!/<script\b[^>]*\bsrc=/i.test(html),'Admin page must not require a separate JS route');
assert(js.includes("document.documentElement.dataset.adminReady='true'"));
console.log('PASS: admin UI contract forbids native dialogs and credential fallback, requires self-contained bootstrap');
