import { collectReopenRecoveryResults, recoverSessionStartup, sampleSessionReopenReportSync,
 sealSessionReopenReport, type SessionDbHandle } from "../../../../storage";

/** Storage-only recovery sites stop before queues/timers start; seal their exact successful writer result. */
export function recoverWithReopenReport(db: SessionDbHandle, now: () => string) {
 const report=sampleSessionReopenReportSync(db);
 const result=recoverSessionStartup({db,now,observeReopenReport:true});
 collectReopenRecoveryResults(report,result.reopenReportItems);
 sealSessionReopenReport(db,report);
 return result;
}
