import { failureReason } from "../../lib/diagnostics";
import { stmt } from "../../db/connection";

export function healthRecord(name,data) {
  return stmt("INSERT OR REPLACE INTO channel_state VALUES(?,?)","health/"+name,JSON.stringify({time:Date.now(),...data})).run();
}

export function reportFailure(operation, error) {
  const detail = failureReason(error);
  console.error(JSON.stringify({ time: new Date().toISOString(), operation, detail }));
  return detail;
}
