import type { Postcondition } from "./postconditions";

export type FileSkillAction = "find" | "open" | "open_with" | "create" | "rename" | "move" | "copy" | "delete" | "reveal_in_explorer";
export interface FileSkillRequest {
  action: FileSkillAction; path?: string; folder?: string; name?: string; type?: string;
  after?: string; destination?: string; application?: string; confirmed?: boolean;
  modifiedAfter?: string; modifiedBefore?: string; limit?: number;
}
export interface FileMatch { path: string; name: string; kind: "file" | "folder"; modifiedAt: string }
export interface FileSkillResult { status: "ok" | "failed" | "ambiguous" | "unverified"; message: string; matches?: FileMatch[]; postcondition?: Postcondition }

const SYSTEM_PATHS = [/^\\\\\?\\globalroot/i, /^[a-z]:\\windows(?:\\|$)/i, /^[a-z]:\\program files(?: \(x86\))?(?:\\|$)/i, /^[a-z]:\\programdata(?:\\|$)/i];
export function isBlockedSystemPath(path: string): boolean { const p = path.replaceAll("/", "\\"); return SYSTEM_PATHS.some((re) => re.test(p)); }
export function resolveFileAction(request: FileSkillRequest, matchCount = 0): FileSkillResult | null {
  if (["open", "open_with", "rename", "move", "copy", "delete", "reveal_in_explorer"].includes(request.action) && !request.path) return { status: "failed", message: `${request.action} requires an exact path.` };
  if (request.path && isBlockedSystemPath(request.path)) return { status: "failed", message: "System and program installation folders are blocked." };
  if (["rename", "move", "copy"].includes(request.action) && !request.destination && !request.after) return { status: "failed", message: `${request.action} requires destination or new name.` };
  if (request.action === "delete" && !request.confirmed) return { status: "failed", message: "Delete requires explicit confirmation; files must be moved to the Recycle Bin." };
  if (request.action === "find" && matchCount > 1) return { status: "ambiguous", message: `Found ${matchCount} matches; show the list and ask which exact item.` };
  return null;
}
