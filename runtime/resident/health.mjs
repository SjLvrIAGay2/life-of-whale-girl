import { failureReason } from "../../lib/diagnostics";
import { stmt } from "../../db/connection";

export function healthRecord(name,data) {
  return stmt("INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value","health/"+name,JSON.stringify({time:Date.now(),...data})).run();
}

export function reportFailure(operation, error) {
  const detail = failureReason(error);
  console.error(JSON.stringify({ time: new Date().toISOString(), operation, detail }));
  return detail;
}
