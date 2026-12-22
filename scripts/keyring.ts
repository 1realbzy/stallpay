// Explicit operator-only local/Testnet custody management. Never logs keys.
import "../src/config.ts";
import { openDatabase, assertRecoveryCleared, backupDatabase } from "../src/database.ts";
import { verifyAuditIntegrity } from "../src/auditIntegrity.ts";
import { configuredKeyVersion, prepareKeyringFile } from "../src/keyring.ts";
import { rotateEncryptionKeys, verifyKeyInventory } from "../src/keyRotation.ts";

const [action,...args]=process.argv.slice(2);
function option(name:string):string {
  const positions=args.flatMap((value,i)=>value===name?[i]:[]);
  if(positions.length!==1||!args[positions[0]+1]||args[positions[0]+1].startsWith("--"))throw new Error("Required keyring argument missing.");
  return args[positions[0]+1];
}
try{
  if(action==="prepare"){
    const target=option("--to"),file=option("--file");
    prepareKeyringFile(file,target);
    console.log("Prepared new keyring file without printing key material; retain it securely.");
  }else if(action==="verify"){
    const db=openDatabase();try{
      const audit=verifyAuditIntegrity(db);
      const counts=verifyKeyInventory(db);
      console.log(JSON.stringify({keyVersion:configuredKeyVersion(),counts,auditSequence:audit.sequence}));
    }finally{db.close();}
  }else if(action==="rotate"){
    if(!args.includes("--confirm-offline"))throw new Error("Stop service and CLI writers, backup data and keys, then explicitly pass --confirm-offline.");
    assertRecoveryCleared();
    const target=option("--to");
    const backup=option("--backup");
    const check=openDatabase();try{verifyAuditIntegrity(check);verifyKeyInventory(check);}finally{check.close();}
    await backupDatabase(backup);
    const db=openDatabase();
    try{
      const counts=rotateEncryptionKeys(db,target);
      console.log(JSON.stringify({rotatedTo:target,counts,next:"Set STALLPAY_KEY_VERSION to the new version, verify before restarting. All merchant sessions revoked."}));
    }finally{db.close();}
  }else throw new Error("Use prepare --to VERSION --file PATH, verify, or rotate --to VERSION --backup PATH --confirm-offline.");
}catch{
  // Underlying database/crypto exceptions cannot leak sensitive input.
  console.error("Keyring operation refused or failed. No secrets are printed. Check configuration, key versions, audit integrity, recovery gate and offline procedure.");
  process.exitCode=1;
}
