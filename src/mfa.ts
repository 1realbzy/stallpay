import {createHmac,randomBytes,timingSafeEqual} from "node:crypto";

const ALPHABET="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function generateTotpSecret():string{
 let bits=0,value=0,out="";
 for(const byte of randomBytes(20)){
   value=(value<<8)|byte;bits+=8;
   while(bits>=5){out+=ALPHABET[(value>>>(bits-5))&31];bits-=5;}
 }
 if(bits)out+=ALPHABET[(value<<(5-bits))&31];
 return out;
}
function decode(secret:string):Buffer{
 if(!/^[A-Z2-7]{32}$/.test(secret))throw new Error("Invalid TOTP secret.");
 let bits=0,value=0;const bytes:number[]=[];
 for(const ch of secret){value=(value<<5)|ALPHABET.indexOf(ch);bits+=5;if(bits>=8){bytes.push((value>>>(bits-8))&255);bits-=8;}}
 return Buffer.from(bytes);
}
function codeAt(secret:string,counter:number):string{
 if(!Number.isSafeInteger(counter)||counter<0)throw new Error("Invalid TOTP counter.");
 const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(counter));
 const h=createHmac("sha1",decode(secret)).update(b).digest();
 return ((h.readUInt32BE(h[h.length-1]&15)&0x7fffffff)%1_000_000).toString().padStart(6,"0");
}
export function totpCode(secret:string,now=Date.now()):string{return codeAt(secret,Math.floor(now/30_000));}
export function matchTotp(secret:string,input:unknown,now=Date.now(),lastCounter=-1):number|undefined{
 if(typeof input!=="string"||!/^\d{6}$/.test(input))return;
 const cur=Math.floor(now/30_000);
 // prefer current, then adjacent counters to allow a single clock-step drift
 // and atomically preserve the highest consumed counter on successful login.
 for(const n of [cur,cur-1,cur+1]){
   if(n<=lastCounter||n<0)continue;
   if(timingSafeEqual(Buffer.from(codeAt(secret,n)),Buffer.from(input)))return n;
 }
}
export function generateRecoveryCodes():string[]{return Array.from({length:8},()=>randomBytes(18).toString("base64url"));}
