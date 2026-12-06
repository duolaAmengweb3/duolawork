import fs from 'node:fs';
import path from 'node:path';

// Resolve the nearest existing parent as well, so a new file under a symlink is
// evaluated against its physical destination rather than its apparent prefix.
export function isPathInWorkspace(root:string,input:unknown) {
 if(typeof input!=='string'||!input||input.includes('\0')||/^[a-z][a-z\d+.-]*:\/\//i.test(input))return false;
 try {
  const physicalRoot=fs.realpathSync(root);let candidate=path.resolve(root,input);const missing:string[]=[];
  while(!fs.existsSync(candidate)){
   const parent=path.dirname(candidate);if(parent===candidate)return false;
   missing.unshift(path.basename(candidate));candidate=parent;
  }
  const physical=path.resolve(fs.realpathSync(candidate),...missing);
  const relative=path.relative(physicalRoot,physical);
  return !relative||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
 }catch{return false;}
}
