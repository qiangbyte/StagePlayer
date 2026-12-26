import type {ProgramItem} from './program-store.js';

// 现场跳过只在这一次现场模式生效。快速编排里的勾选随节目单保存。
const temporary=new Set<ProgramItem>();
export const skipped=(it?:ProgramItem)=>!!it && (!!it.skipped || temporary.has(it));
export function skipOnce(it:ProgramItem){temporary.add(it);}
export function resumeSkipped(){temporary.clear();}
export function temporaryCount(){return temporary.size;}
