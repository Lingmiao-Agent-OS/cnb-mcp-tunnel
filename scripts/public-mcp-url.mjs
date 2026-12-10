export function publicMcpUrl(value){
  if(value===null||value===undefined||value==='')return null;
  if(typeof value!=='string'||value.length>2048||/[\s\\\x00-\x1f\x7f]/.test(value)||value.includes('?')||value.includes('#')||!/^https:\/\//i.test(value))throw new Error('Invalid public MCP URL');
  const url=new URL(value);
  if(url.protocol!=='https:'||!url.hostname||url.username||url.password||value.slice(8).split('/')[0].includes('@')||url.pathname!=='/mcp'||url.search||url.hash)throw new Error('GATEWAY_PUBLIC_MCP_URL must be an HTTPS URL ending in /mcp, without credentials, query or fragment');
  return url.href;
}
