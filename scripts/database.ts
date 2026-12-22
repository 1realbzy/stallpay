import path from "node:path";
import { backupDatabase, restoreDatabase, verifyDatabase, databasePath, acknowledgeRecovery } from "../src/database.ts";
import { migrateLegacyJson } from "../src/databaseMigration.ts";

const [command,...args]=process.argv.slice(2);
function required(flag:string):string {
  const value=args[args.indexOf(flag)+1];
  if(!args.includes(flag) || !value || value.startsWith("--"))throw new Error("Required argument: "+flag);
  return value;
}
try {
  if(command==="migrate-legacy"){
    if(!args.includes("--confirm-stopped-and-ownership-verified"))throw new Error("Stop all legacy writers and verify target merchant controls the legacy wallet. Supply --confirm-stopped-and-ownership-verified.");
    const result=await migrateLegacyJson(path.resolve(required("--source")),required("--merchant"));
    console.log(JSON.stringify(result,null,2));
  }else if(command==="backup"){
    await backupDatabase(required("--out"));
    console.log("Verified standalone SQLite backup created.");
  }else if(command==="restore"){
    restoreDatabase(required("--from"),required("--out"));
    console.log("Verified restored database created at fresh destination.");
  }else if(command==="verify"){
    verifyDatabase(args.includes("--file")?required("--file"):databasePath);
    console.log("SQLite integrity, foreign keys and schema verified.");
  }else if(command==="acknowledge-recovery"){
    if(!args.includes("--confirm-ledger-provider-reconciled"))throw new Error("Reconcile ledger/provider state after the restored snapshot; supply --confirm-ledger-provider-reconciled only when confirmed.");
    acknowledgeRecovery();
    console.log("Recovery reconciliation acknowledged. New financial writes are allowed.");
  }else throw new Error("Use migrate-legacy, backup, restore, verify or acknowledge-recovery.");
}catch(error){console.error(error instanceof Error?error.message:"Database command failed.");process.exitCode=1;}
