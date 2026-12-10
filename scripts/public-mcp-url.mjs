// The root is the canonical MCP resource. /mcp is accepted as a migration
// input and remains a supported transport alias.
export function publicMcpUrl(value){
  if(value===null||value===undefined||value==='')return null;
  if(typeof value!=='string'||value.length>2048||/[\s\\\x00-\x1f\x7f]/.test(value)||!/https:\/\//i.test(value)||value.includes('?')||value.includes('#'))throw new Error('Invalid public MCP URL');
  const match=/^https:\/\/([^/]+)(\/(?:mcp)?)?$/i.exec(value);
  if(!match||match[1].includes('@')||(match[2]&&match[2]!=='/'&&match[2]!=='/mcp'))throw new Error('Use an HTTPS origin, without credentials, query or fragment');
  const url=new URL(value);
  if(url.protocol!=='https:'||!url.hostname||url.username||url.password||url.search||url.hash||!['/','/mcp'].includes(url.pathname))throw new Error('Use an HTTPS origin, without credentials, query or fragment');
  return url.origin;
}
