import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import type { Page } from "playwright";
import type { VisualResource } from "./result.js";
import { syntheticImage } from "./synthetic-image.js";

export const syntheticAsset = /^\/__app-storyboard-image\/([a-f0-9]{32})-(\d{2,3})x(\d{2,3})\.png$/;
const maxBytes = 8 * 1024 * 1024;
const loopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);
export const resourceKey = (address: string) => createHash("sha256").update(address).digest("hex").slice(0, 24);

/** 외부 이미지 주소에는 인증 정보, 프래그먼트, 비보안 원격 HTTP를 허용하지 않는다. */
export function imageOrigin(value: string) {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || url.protocol === "http:" && loopback(url.hostname)) ? url.origin : undefined;
}
function publicIPv4(address: string) {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) &&
    !(a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && [0, 168].includes(b) ||
      a === 100 && b >= 64 && b <= 127 || a === 198 && [18, 19].includes(b) ||
      a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113);
}
function imageMime(type: string, body: Buffer) {
  if (type === "image/png") return body.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (type === "image/jpeg") return body[0] === 255 && body[1] === 216 && body[2] === 255;
  if (type === "image/gif") return /^GIF8[79]a$/.test(body.subarray(0,6).toString());
  if (type === "image/webp") return body.subarray(0,4).toString() === "RIFF" && body.subarray(8,12).toString() === "WEBP";
  if (type === "image/avif" || type === "image/heic") return body.subarray(4,8).toString() === "ftyp" &&
    /avif|avis|heic|heix|mif1/.test(body.subarray(8,40).toString());
  if (type === "image/bmp") return body.subarray(0,2).toString() === "BM";
  return false;
}
type ImageResult = { status: VisualResource["status"]; reason?: string; httpStatus?: number; body?: Buffer; mime?: string };

/** 승인 origin만 GET으로 조회한다. DNS 주소를 검증하고 연결에 고정하며 브라우저의 쿠키/헤더를 전달하지 않는다. */
export async function fetchImage(initial: URL, approved: ReadonlySet<string>, deadline = Date.now() + 6500): Promise<ImageResult> {
  let url = initial;
  for (let hop=0; hop<=2; hop++) {
    if (!imageOrigin(url.href) || !approved.has(url.origin)) return { status:"blocked", reason:"Image origin or redirect not approved." };
    const host = url.hostname.replace(/^\[|\]$/g,"");
    let address: string;
    try {
      const local = loopback(url.hostname);
      // 정확한 로컬 주소는 사용자 승인 시에만 사용한다. 외부 DNS는 공인 주소로 제한한다.
      address = local ? (host === "::1" ? "::1" : "127.0.0.1") :
        await Promise.race([lookup(host, { family: 4 }).then(x=>x.address), new Promise<never>((_, reject)=> {
          const timer=setTimeout(()=>reject(new Error("DNS deadline")),Math.max(1,deadline-Date.now()));timer.unref();
        })]);
      if (!local && !publicIPv4(address)) return {status:"blocked",reason:"Image host resolved to a non-public address."};
    } catch { return {status:"timeout",reason:"Image address could not be resolved before the deadline."}; }
    if (Date.now()>=deadline) return {status:"timeout",reason:"Image deadline expired."};
    const result = await new Promise<ImageResult & {redirect?: string}>(resolve=>{
      let settled=false;
      const finish=(x:ImageResult & {redirect?:string})=>{if(!settled){settled=true;clearTimeout(timer);resolve(x)}};
      const pinned:LookupFunction=(_host,opts,callback)=>{
        const family=isIP(address);
        callback(null,opts.all?[{address,family}]:address,family);
      };
      const client=(url.protocol==="https:"?httpsRequest:httpRequest)(url,{
        method:"GET", headers:{Accept:"image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.5"},
        agent:false, family:isIP(address), lookup:pinned,
      },res=>{
        const status=res.statusCode??0;
        if(status>=300&&status<400&&res.headers.location){res.destroy();finish({status:"pending",httpStatus:status,redirect:res.headers.location});return}
        if(status!==200){res.destroy();finish({status:"server-error",httpStatus:status,reason:"Image server returned HTTP "+status+"."});return}
        const mime=String(res.headers["content-type"]??"").split(";")[0].trim().toLowerCase();
        if(!/^image\/(?:png|jpeg|gif|webp|avif|heic|bmp)$/.test(mime)||Number(res.headers["content-length"])>maxBytes){
          res.destroy();finish({status:"invalid-image",httpStatus:status,reason:"Unsupported image Content-Type or size."});return;
        }
        let size=0;const chunks:Buffer[]=[];
        res.on("data",(buf:Buffer)=>{size+=buf.length;if(size>maxBytes){res.destroy();finish({status:"invalid-image",httpStatus:status,reason:"Image exceeds the byte limit."})}else chunks.push(buf)});
        res.on("end",()=>{const body=Buffer.concat(chunks);finish(imageMime(mime,body)?{status:"loaded",httpStatus:status,body,mime}:{status:"invalid-image",httpStatus:status,reason:"The response does not contain a supported image."})});
        res.on("error",()=>finish({status:"server-error",reason:"Image response interrupted."}));
      });
      const timer=setTimeout(()=>{finish({status:"timeout",reason:"Image request deadline expired."});client.destroy()},Math.max(1,deadline-Date.now()));
      client.on("error",()=>finish({status:"server-error",reason:"Image connection failed."}));
      client.end();
    });
    if(!result.redirect)return result;
    const next=URL.parse(result.redirect,url);
    if(!next||next.origin!==url.origin||!approved.has(next.origin))return {status:"blocked",httpStatus:result.httpStatus,reason:"Image redirect leaves its approved origin."};
    url=next;
  }
  return {status:"blocked",reason:"Image redirect limit reached."};
}

/** API JSON에는 요청 문자열이 아니라 실제 이미지 후보의 정확한 주소만 메모리에 유지한다. */
export function collectImageEvidence(body: unknown, base: URL, source: VisualResource["source"], evidence: Map<string, VisualResource["source"]>) {
  let count=0;
  function visit(value: unknown, depth: number) {
    if(depth>10||count++>20000)return;
    if(typeof value==="string" && value.length<=4096 && /^(?:https?:\/\/|\/__app-storyboard-image\/)/.test(value)){
      const url=URL.parse(value,base);
      if(url && imageOrigin(url.href))evidence.set(url.href,source);
    } else if(value && typeof value==="object")for(const item of Object.values(value))visit(item,depth+1);
  }
  visit(body,0);
}

/** DOM에 실제 지정된 src/currentSrc 또는 배경 이미지의 주소인지 확인한다. */
export async function imageInDOM(page: Page, address: string) {
  try{return await page.evaluate((address)=>{
    const same=(v:string|null)=>{try{return !!v&&new URL(v,document.baseURI).href===address}catch{return false}};
    if([...document.images].some(img=>same(img.currentSrc)||same(img.getAttribute("src"))||
      (img.getAttribute("srcset")??"").split(",").some(x=>same(x.trim().split(/\s+/)[0]))))return true;
    if([...document.querySelectorAll("svg image")].some(e=>same(e.getAttribute("href")??e.getAttribute("xlink:href"))))return true;
    return [...document.querySelectorAll("body *")].slice(0,4000).some(el=>[...getComputedStyle(el).backgroundImage.matchAll(/url\(["']?([^"')]+)["']?\)/g)].some(m=>same(m[1])));
  },address)}catch{return false}
}

export function fixtureImage(url: URL, source: VisualResource["source"]|undefined) {
  const m=syntheticAsset.exec(url.pathname);
  if(source!=="generated-mock"||!m||url.search)return;
  const width=Number(m[2]),height=Number(m[3]);
  if(width<64||width>512||height<64||height>512)return;
  return syntheticImage(m[1],width,height);
}

/** 합성 리소스 주소만 지문화하여 응답의 실제 사용자 데이터는 캡처 유효성 키에 포함하지 않는다. */
export function fixtureVisualKey(mocks: readonly {json:unknown}[]){
  const urls=new Set<string>();
  for(const mock of mocks){
    const entries=JSON.stringify(mock.json).matchAll(/\/__app-storyboard-image\/[a-f0-9]{32}-\d{2,3}x\d{2,3}\.png/g);
    for(const entry of entries)urls.add(entry[0]);
  }
  return urls.size?resourceKey([...urls].sort().join("\n")):undefined;
}
