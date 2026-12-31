import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { readBoard, runtimeFile } from "./direct-board.js";

const digest = (bytes: string|Buffer) => createHash("sha256").update(bytes).digest("hex");

// Git은 참조와 객체만 읽는다. checkout, 필터, 원격 객체 가져오기와 사용자 훅은 사용하지 않는다.
function git(root: string, args: string[], input?: string) {
  return execFileSync("git", ["--no-optional-locks","--no-replace-objects","-c","core.fsmonitor=false", ...args], {
    cwd: root, timeout: 15_000, env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"},
    stdio:["pipe","pipe","ignore"],maxBuffer:64*1024*1024,input,
  });
}
function revision(root: string, value: string) {
  try {
    if (!/^[\p{L}\d_][\p{L}\d_.\/-]{0,220}$/u.test(value) || value.includes("..")) throw Error();
    return git(root,["rev-parse","--verify","--end-of-options",value+"^{commit}"]).toString().trim();
  } catch { throw Error("Unknown or invalid Git revision."); }
}

type Inputs = Record<string,{hash:string}>;
function matches(root: string, sha: string, files: Inputs, allowedName:(s:string)=>boolean) {
  // HEAD가 같아도 미커밋 변경이 있을 수 있다. 해당 커밋의 실제 blob과 인덱스 전체를 대조한다.
  const ids = new Map<string,string>();
  for (const entry of git(root,["ls-tree","-rlz",sha,"--","."]).toString().split("\0")) {
    const match = /^100[0-7]{3} blob ([a-f0-9]+)\s+(\d+)\t([\s\S]+)$/.exec(entry);
    if (match && ((+match[2] <= 2500000 && allowedName(match[3])) ||
         (+match[2] <= 2800000 && Object.hasOwn(files,match[3])))) ids.set(match[3],match[1]);
  }
  if (ids.size !== Object.keys(files).length || !ids.size) return false;
  const names = [...ids.keys()];
  for (let i=0;i<names.length;i+=20) {
    const batch = names.slice(i,i+20);
    const content = git(root,["cat-file","--batch"],batch.map(f=>ids.get(f)).join("\n")+"\n");
    let pos = 0;
    for (const file of batch) {
      const end = content.indexOf(10,pos);
      const [id,kind,size] = content.toString("ascii",pos,end).split(" ");
      if (id !== ids.get(file) || kind !== "blob" || digest(content.subarray(end+1,end+1+Number(size))) !== files[file]?.hash) return false;
      pos = end + Number(size) + 2;
    }
  }
  return true;
}

function regular(file:string, max=128*1024*1024) {
  const stat = lstatSync(file,{throwIfNoEntry:false});
  return stat?.isFile() && stat.size <= max && stat.nlink === 1 && realpathSync(file) === file;
}
function folders(dir:string,pattern:RegExp) {
  return readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory() && pattern.test(d.name)).map(d=>join(dir,d.name));
}

async function snapshot(root:string, store:string, sha:string) {
  const {allowedName} = await import(runtimeFile("runner/files.mjs"));
  const candidates = [store,...folders(store,/^board-[\w-]+$/)];
  const snapshots = candidates.flatMap(dir=>[dir,...folders(dir,/^design-history-[\w-]+$/)])
    .flatMap(work=>{
      const manifest = join(work,"draft.json");
      if (!regular(manifest)) return [];
      const draft = JSON.parse(readFileSync(manifest,"utf8"));
      return draft.index ? [{work,draft}] : [];
    }).sort((a,b)=>Number(b.draft.index.commit === sha)-Number(a.draft.index.commit === sha));
  for (const {work,draft} of snapshots) {
    const file = join(work,"storyboard.json");
    if (!regular(file) || draft.hash !== digest(readFileSync(file))) continue;
    const board = await readBoard(work,file);
    const index:Inputs = Object.assign(Object.create(null),draft.index.files);
    if (Object.entries(board.metadata.sourceHashes || {}).some(([f,h])=>index[f]?.hash!==h)) continue;
    // 배포 패키지 파일은 Git 추적 범위 밖이다. 로컬 이미지와 글꼴은 텍스트 목록에 없어도 검증한다.
    let conflict = false;
    for (const resource of board.design?.resources || []) {
      if (resource.status !== "loaded") {
        if (resource.file && !resource.file.split("/").includes("node_modules") && !index[resource.file]) conflict = true;
        continue;
      }
      for (const part of [resource,...(resource.dependencies || [])]) {
        if (!part.file || !part.hash || part.file.split("/").includes("node_modules")) continue;
        if (index[part.file] && index[part.file].hash !== part.hash) conflict = true;
        index[part.file] = {hash:part.hash};
      }
    }
    if (!conflict && matches(root,sha,index,allowedName)) return {board,index};
  }
  throw Error("No verified saved input for revision " + sha.slice(0,10) + ". Analyze a clean copy first or compare two explicit board files.");
}

export async function compareCommand(args:string[],cwd:string) {
  const option = {type:"string"} as const;
  const {values:v} = parseArgs({args,options:{before:option,after:option,output:option,project:option,from:option,to:option,store:option}});
  if (!v.output?.endsWith(".html")) throw Error("Specify a new .html file with --output.");
  const dest = join(realpathSync(dirname(resolve(cwd,v.output))),basename(v.output));
  let before,after;
  let from = "이전 분석본", to = "이후 분석본";
  let files;
  if (v.project && v.from && v.to && !v.before && !v.after) {
    const root = realpathSync(resolve(cwd,v.project));
    from = revision(root,v.from);
    to = revision(root,v.to);
    const key = digest(JSON.stringify([root,process.env.STORYBOARD_MODEL || "Codex"])).slice(0,20);
    const store = realpathSync(v.store ? resolve(cwd,v.store) : join(homedir(),".app-storyboard","direct",key));
    if ([root,store].some(dir=>dest.startsWith(dir+sep))) throw Error("Save comparison outside the project and analysis store.");
    const session = join(store,"session.json");
    if (!regular(session,65536) || JSON.parse(readFileSync(session,"utf8")).root !== root)
      throw Error("Analysis store must belong to the same project.");
    const a = await snapshot(root,store,from), b = await snapshot(root,store,to);
    before = a.board;
    after = b.board;
    const {diff} = await import(runtimeFile("runner/impact.mjs"));
    files = diff(a.index,b.index);
  } else if (v.before && v.after && !v.project && !v.store && !v.from && !v.to) {
    before = await readBoard(cwd,v.before);
    after = await readBoard(cwd,v.after);
    from += " · " + basename(v.before);
    to += " · " + basename(v.after);
  } else throw Error("Select --project --from --to, or --before and --after.");
  const {comparison} = await import(runtimeFile("renderer/compare.mjs"));
  const {html,summary} = comparison(before,after,from,to,files);
  writeFileSync(dest,html,{flag:"wx",mode:0o600});
  console.log(JSON.stringify({from,to,html:dest,...summary}));
}
