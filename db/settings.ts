import { one, stmt } from "./connection";

export type Setting = {
  id: string;
  name: string;
  value: string;
  made: number;
  parent: string | null;
};

export async function currentSetting(name: string) {
  return one<Setting>(
    "SELECT * FROM agent_versions WHERE name=? ORDER BY made DESC,ordinal DESC LIMIT 1",
    name,
  );
}
export function saveVersion(
  name: string,
  value: string,
  parent: string | null,
  now: number,
  id: string = crypto.randomUUID(),
) {
  return stmt(
    "INSERT INTO agent_versions(id,name,value,parent,made) VALUES (?,?,?,?,?)",
    id,
    name,
    value,
    parent,
    now,
  );
}
