import assert from 'node:assert/strict';
export async function loginAdmin(origin,password){
  const r=await fetch(origin+'/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password})});
  assert.equal(r.status,200);const data=await r.json();assert.match(data.sessionToken,/^adm_/);return data.sessionToken;
}
