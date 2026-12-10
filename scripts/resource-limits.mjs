import * as fs from 'node:fs/promises';
import { join } from 'node:path';

// Read the process's own cgroup v2, not host /proc/meminfo or system-wide CPU.
// Unsupported layouts and inaccessible files are reported as unknown.
export async function readResourceLimits(){
  try{
    const path=(await fs.readFile('/proc/self/cgroup','utf8')).split('\n').find(s=>s.startsWith('0::'))?.slice(3);
    if(!path?.startsWith('/')||path.split('/').some(s=>s==='..'||s==='.')||path.includes('\0'))return null;
    const root=join('/sys/fs/cgroup',path.slice(1));
    const read=async name=>{try{return (await fs.readFile(join(root,name),'utf8')).trim();}catch{return null;}};
    const amount=value=>{
      if(value==='max')return 'unlimited';
      if(typeof value!=='string'||!/^\d+$/.test(value))return null;
      const n=Number(value);return Number.isSafeInteger(n)?n:null;
    };
    const [memory,memoryMax,swapMax,cpu,pids,pidsMax]=await Promise.all([
      read('memory.current'),read('memory.max'),read('memory.swap.max'),read('cpu.max'),read('pids.current'),read('pids.max')
    ]);
    if([memory,memoryMax,swapMax,cpu,pids,pidsMax].every(x=>x===null))return null;
    const [quota,period]=(cpu||'').split(/\s+/).map(amount);
    const cpuLimitCores=quota==='unlimited'?'unlimited':typeof quota==='number'&&typeof period==='number'&&period>0?quota/period:null;
    return {source:'cgroup-v2',memoryBytes:amount(memory),memoryLimitBytes:amount(memoryMax),memorySwapLimitBytes:amount(swapMax),cpuLimitCores,pids:amount(pids),pidsLimit:amount(pidsMax)};
  }catch{return null;}
}
