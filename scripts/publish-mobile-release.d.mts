import type { MobileReleaseEntry } from '../src/server/mobile-releases.js';
export function publishAndroidRelease(options:{
  sourceDir:string;
  targetDir:string;
  verify?:(entry:MobileReleaseEntry)=>Promise<void>;
}):Promise<{published:boolean;unchanged?:boolean;versionName:string;versionCode?:number;sha256?:string;targetDir:string}>;
