import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { backupDatabase, restoreDatabase, verifyDatabase, databasePath, acknowledgeRecovery, migrateLegacyAuditDatabase } from "../src/database.ts";
import { createAuditCheckpoint, type AuditCheckpoint } from "../src/auditIntegrity.ts";
import { readOnlyReconciliationReport, type ReconciliationReport, type ReconciliationDisposition } from "../src/reconciliationReport.ts";
import { migrateLegacyJson } from "../src/databaseMigration.ts";

const [command,...args]=process.argv.slice(2);
function required(flag:string):string {
  const value=args[args.indexOf(flag)+1];
  if(!args.includes(flag) || !value || value.startsWith("--"))throw new Error("Required argument: "+flag);
  return value;
}
function fileArgument():string {return args.includes("--file")?required("--file"):databasePath;}
function readJson<T>(file:string):T{return JSON.parse(readFileSync(file,"utf8")) as T;}
function saveNew(file:string,value:unknown) {
  file=path.resolve(file);
  mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
}
function checkpointFor(file:string) {
  const db=new DatabaseSync(file,{readOnly:true});
  try{return createAuditCheckpoint(db);}finally{db.close();}
}
try {
  if(command==="migrate-legacy"){
    if(!args.includes("--confirm-stopped-and-ownership-verified"))throw new Error("Stop all legacy writers and verify target merchant controls the legacy wallet. Supply --confirm-stopped-and-ownership-verified.");
    const result=await migrateLegacyJson(path.resolve(required("--source")),required("--merchant"));
    console.log(JSON.stringify(result,null,2));
  }else if(command==="migrate-audit"){
    if(!args.includes("--confirm-stopped-and-legacy-reviewed"))throw new Error("Stop all writers, preserve a schema-v1 backup, and review legacy state before explicit audit bootstrap.");
    migrateLegacyAuditDatabase();
    console.log("Legacy snapshot bootstrapped into authenticated audit history; no retroactive authenticity asserted.");
  }else if(command==="backup"){
    const out=required("--out");
    await backupDatabase(out);
    if(args.includes("--checkpoint-out"))saveNew(required("--checkpoint-out"),checkpointFor(out));
    console.log("Verified standalone SQLite backup created. Keep any checkpoint in independent protected storage.");
  }else if(command==="restore"){
    restoreDatabase(required("--from"),required("--out"),args.includes("--checkpoint")?readJson<AuditCheckpoint>(required("--checkpoint")):undefined);
    console.log("Verified restored database created at fresh destination. Sessions revoked and financial writes fenced.");
  }else if(command==="verify"){
    verifyDatabase(fileArgument(),args.includes("--checkpoint")?readJson<AuditCheckpoint>(required("--checkpoint")):undefined);
    console.log("SQLite integrity, foreign keys, schema and authenticated audit verified.");
  }else if(command==="audit-checkpoint"){
    const file=fileArgument();
    verifyDatabase(file);
    saveNew(required("--out"),checkpointFor(file));
    console.log("Signed audit checkpoint exported. Keep an independent protected copy; local tail integrity cannot prove no truncation.");
  }else if(command==="audit-verify"){
    const file=fileArgument(),checkpoint=args.includes("--checkpoint")?readJson<AuditCheckpoint>(required("--checkpoint")):undefined;
    verifyDatabase(file,checkpoint);
    console.log(checkpoint?"Authenticated audit and trusted checkpoint prefix verified.":"Authenticated audit verified; no independent checkpoint supplied, so valid suffix truncation remains undetectable.");
  }else if(command==="reconcile-report"){
    const file=fileArgument();
    verifyDatabase(file,args.includes("--checkpoint")?readJson<AuditCheckpoint>(required("--checkpoint")):undefined);
    const report=readOnlyReconciliationReport(file);
    saveNew(required("--out"),report);
    console.log(JSON.stringify(report.summary));
    if(report.summary.blocking||report.summary.manualReview){console.error("Local reconciliation findings require review; no financial mutation performed.");process.exitCode=2;}
    else console.log("Local consistency looks clean; this is not fresh ledger/provider verification.");
  }else if(command==="acknowledge-recovery"){
    if(!args.includes("--confirm-ledger-provider-reconciled"))throw new Error("Independently reconcile ledger/provider state after the restored snapshot; supply --confirm-ledger-provider-reconciled only when confirmed.");
    const report=readJson<ReconciliationReport>(required("--report"));
    const dispositions=args.includes("--dispositions")?readJson<ReconciliationDisposition[]>(required("--dispositions")):[];
    acknowledgeRecovery(report,dispositions);
    console.log("Signed local report and operator recovery reconciliation acknowledged. New financial writes are allowed.");
  }else throw new Error("Use migrate-legacy, migrate-audit, backup, restore, verify, audit-checkpoint, audit-verify, reconcile-report or acknowledge-recovery.");
}catch(error){console.error(error instanceof Error?error.message:"Database command failed.");process.exitCode=1;}
