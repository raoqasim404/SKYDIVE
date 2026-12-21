import type { UiTreeSnapshot, WindowInfo } from "../types/overfly";
import type { Postcondition } from "../skills/postconditions";

export type UiActAction = "click" | "double_click" | "right_click" | "select" | "toggle" | "expand" | "scroll_until_found" | "drag" | "type" | "clear_and_type" | "press_keys" | "read";
export interface UiActResult { status: "ok" | "failed" | "ambiguous" | "unverified"; message: string; candidates?: string[] }
export interface OcrBox { text: string; rect: { x: number; y: number; width: number; height: number }; confidence: number }
/** Apply the same exact-first, then contains ambiguity policy to local OCR results. */
export function matchOcrBoxes(boxes: OcrBox[], query: string): { matches: OcrBox[]; kind: "exact" | "contains" | "none" } {
  const q = query.trim().toLocaleLowerCase();
  const eligible = boxes.filter((box) => box.text.trim() && box.confidence >= 0.35);
  const exact = eligible.filter((box) => box.text.trim().toLocaleLowerCase() === q);
  if (exact.length) return { matches: exact, kind: "exact" };
  const contains = eligible.filter((box) => box.text.toLocaleLowerCase().includes(q));
  return contains.length ? { matches: contains, kind: "contains" } : { matches: [], kind: "none" };
}
export interface UiActTarget {
  window: string; name: string; controlType?: string; parentHint?: string; action: UiActAction;
  text?: string; keys?: string[]; destination?: string; postcondition?: Postcondition;
}
const normalize = (value: string) => value.trim().toLocaleLowerCase();
export function matchNamedElement<T extends { name: string; control_type: string }>(elements: T[], name: string, controlType?: string): { matches: T[]; kind: "exact" | "contains" | "none" } {
  const query = normalize(name);
  const eligible = elements.filter((item) => !controlType || normalize(item.control_type) === normalize(controlType));
  const exact = eligible.filter((item) => normalize(item.name) === query);
  if (exact.length) return { matches: exact, kind: "exact" as const };
  const contains = eligible.filter((item) => normalize(item.name).includes(query));
  return contains.length ? { matches: contains, kind: "contains" as const } : { matches: [], kind: "none" as const };
}
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { let d = row[0]; row[0] = i; for (let j = 1; j <= b.length; j++) { const p = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, d + (a[i - 1] === b[j - 1] ? 0 : 1)); d = p; } }
  return row[b.length];
}
export function closestNames<T extends { name: string }>(items: T[], query: string, limit = 5): string[] {
  return [...new Set(items.map((item) => item.name).filter(Boolean))].sort((a,b)=>editDistance(normalize(a),normalize(query))-editDistance(normalize(b),normalize(query))).slice(0,limit);
}
export interface UiActDeps {
  listWindows(): Promise<WindowInfo[]>; inspect(hwnd: number): Promise<UiTreeSnapshot>;
  click(hwnd: number, snapshotId: string, index: number, name: string, controlType: string, button?: "left" | "right", count?: number): Promise<{message:string;invoked:boolean}>;
  clickPhysical(hwnd:number,snapshotId:string,index:number,name:string,controlType:string):Promise<string>;
  setValue(hwnd:number,index:number,text:string):Promise<void>; focusAndType(hwnd:number,snapshotId:string,index:number,name:string,controlType:string,text:string):Promise<void>;
  read(hwnd:number,index:number):Promise<string|null>;
  verifyPostcondition(condition:Postcondition,hwnd:number,before:UiTreeSnapshot,after:UiTreeSnapshot):Promise<boolean>;
  key?(hwnd:number,key:string):Promise<void>; scroll?(hwnd:number,deltaY:number):Promise<void>; drag?(hwnd:number,from:{x:number;y:number},to:{x:number;y:number}):Promise<void>;
  now?():number;sleep?(ms:number):Promise<void>;
}
export async function runUiAct(target:UiActTarget,deps:UiActDeps):Promise<UiActResult>{
  const now=deps.now??(()=>performance.now()), sleep=deps.sleep??((ms:number)=>new Promise<void>(r=>setTimeout(r,ms))), deadline=now()+1500;
  let lastWindows:WindowInfo[]=[], lastElements:UiTreeSnapshot["elements"]=[];
  while(true){
    lastWindows=await deps.listWindows(); const wm=matchNamedElement(lastWindows.map(w=>({...w,name:`${w.title} ${w.exe_name}`,control_type:"Window"})),target.window);
    if(wm.matches.length>1)return {status:"ambiguous",message:`Multiple windows match ${JSON.stringify(target.window)}.`,candidates:wm.matches.map(w=>w.title)};
    if(wm.matches.length===1){const win=wm.matches[0] as WindowInfo&{name:string;control_type:string};let tree=await deps.inspect(win.hwnd);lastElements=tree.elements;
      let m=matchNamedElement(tree.elements,target.name,target.controlType);
      // Parent/row hint disambiguates with the UIA hierarchy metadata when available.
      if(target.parentHint&&m.matches.length>1){const hinted=m.matches.filter((e)=>normalize(String((e as any).parent_name??(e as any).parent??"")).includes(normalize(target.parentHint!)));if(hinted.length)m={matches:hinted,kind:m.kind};}
      if(m.matches.length>1)return {status:"ambiguous",message:`Multiple controls match ${JSON.stringify(target.name)}; no action was taken.`,candidates:m.matches.map(e=>`${e.control_type} ${e.name}`)};
      if(m.matches.length===1){const e=m.matches[0];if(!e.is_enabled)return {status:"failed",message:`${e.name} is disabled.`};if(e.is_password&&target.action!=="read")return {status:"failed",message:"Password fields are blocked; no interaction was performed."};
        if(target.action==="read"){const v=await deps.read(win.hwnd,e.index);return v===null?{status:"unverified",message:`${e.name} has no readable value.`}:{status:"ok",message:v};}
        if(target.action==="scroll_until_found"){return {status:"failed",message:"Target is already visible; scroll_until_found requires a not-yet-visible target and explicit scroll region support."};}
        if(target.action==="press_keys"){if(!target.keys?.length||!deps.key)return {status:"failed",message:"press_keys requires keys and keyboard support."};for(const key of target.keys)await deps.key(win.hwnd,key);tree=await deps.inspect(win.hwnd);return await verify(target,win.hwnd,tree,tree,deps,e.name);}
        if(target.action==="drag"){if(!target.destination||!deps.drag)return {status:"failed",message:"drag requires a named destination and drag support."};const dm=matchNamedElement(tree.elements,target.destination);if(dm.matches.length!==1)return {status:dm.matches.length?"ambiguous":"failed",message:"Drag destination did not resolve uniquely."};const d=dm.matches[0];await deps.drag(win.hwnd,{x:e.rect.x+e.rect.width/2,y:e.rect.y+e.rect.height/2},{x:d.rect.x+d.rect.width/2,y:d.rect.y+d.rect.height/2});return await verify(target,win.hwnd,tree,await deps.inspect(win.hwnd),deps,e.name);}
        if(target.action==="type"||target.action==="clear_and_type"){if(target.text===undefined)return {status:"failed",message:"Typing requires text."};if(target.action==="clear_and_type"){if(!deps.key)return {status:"failed",message:"Keyboard support unavailable for clear_and_type."};await deps.key(win.hwnd,"CTRL+A");await deps.key(win.hwnd,"BACKSPACE");}try{await deps.setValue(win.hwnd,e.index,target.text);}catch{await deps.focusAndType(win.hwnd,tree.snapshot_id,e.index,e.name,e.control_type,target.text);}const value=await deps.read(win.hwnd,e.index);return value===target.text?{status:"ok",message:`${e.name} value verified.`}:{status:"unverified",message:`Typing into ${e.name} was not verified.`};}
        const button=target.action==="right_click"?"right":"left", count=target.action==="double_click"?2:1;
        const attempt=await deps.click(win.hwnd,tree.snapshot_id,e.index,e.name,e.control_type,button,count);
        let after=await deps.inspect(win.hwnd);
        const signature=(s:UiTreeSnapshot)=>s.elements.map(x=>`${normalize(x.control_type)}:${normalize(x.name)}:${x.is_enabled}`).sort().join("|");
        if(target.action==="click"&&attempt.invoked&&signature(tree)===signature(after)){
          if(e.actions?.includes("Toggle")||e.actions?.includes("SelectionItem")||/\b(send|submit|post|publish|delete|remove|buy|purchase|pay)\b/i.test(e.name))return {status:"unverified",message:`${e.name} was invoked but no UI change was observed; no retry.`};
          const fresh=matchNamedElement(after.elements,e.name,e.control_type);
          if(fresh.matches.length!==1)return {status:"unverified",message:`${e.name} changed or became ambiguous; no retry.`};
          await deps.clickPhysical(win.hwnd,after.snapshot_id,fresh.matches[0].index,fresh.matches[0].name,fresh.matches[0].control_type);
          after=await deps.inspect(win.hwnd);
        }
        if(!target.postcondition)return {status:"unverified",message:`${target.action} on ${e.name} has no declared semantic postcondition.`};
        return await verify(target,win.hwnd,tree,after,deps,e.name,attempt.message);
      }
    }
    if(now()>=deadline)break;await sleep(Math.min(50,Math.max(0,deadline-now())));
  }
  const names=lastElements.length?closestNames(lastElements,target.name):closestNames(lastWindows.map(w=>({name:`${w.title} (${w.exe_name})`})),target.window);
  return {status:"failed",message:`No unique control named ${JSON.stringify(target.name)} was found in ${JSON.stringify(target.window)} after polling for 1.5 seconds.`,candidates:names};
}
async function verify(target:UiActTarget,hwnd:number,before:UiTreeSnapshot,after:UiTreeSnapshot,deps:UiActDeps,name:string,message="Action performed"):Promise<UiActResult>{
  if(!target.postcondition)return {status:"unverified",message:`${name} action has no semantic postcondition.`};
  const ok=await deps.verifyPostcondition(target.postcondition,hwnd,before,after);return ok?{status:"ok",message:`${message}; postcondition ${target.postcondition.type} verified.`}:{status:"unverified",message:`${name} action postcondition ${target.postcondition.type} was not verified.`};
}
