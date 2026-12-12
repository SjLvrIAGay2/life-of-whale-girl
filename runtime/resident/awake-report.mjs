import { all, transaction } from "../../db/connection";

// Compare complete recorded tasks, including failed attempts and directory turns.
// Frame contents and private arguments stay in the database/reporting process.
export function awakeReport(session, from = 1, through = Number.MAX_SAFE_INTEGER) {
  if (!session || !Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 1 || through < from)
    throw Error("请指定清醒会话编号和有效的起止轮次");
  return transaction(async () => {
    const frames = await all(
      `SELECT f.kind,f.at,f.turn_no,f.attempt_no,f.payload FROM (
      SELECT kind,at,turn_no,attempt_no,payload FROM life_context_frames WHERE session_id=?
      UNION ALL
      SELECT s.kind,s.at,s.turn_no,s.attempt_no,s.payload FROM life_context_snapshot_parts s
      WHERE s.session_id=? AND NOT EXISTS(SELECT 1 FROM life_context_frames f WHERE f.session_id=s.session_id
        AND f.kind=s.kind AND f.turn_no=s.turn_no AND f.attempt_no=s.attempt_no)
    ) f WHERE kind IN ('request','response','error') AND turn_no BETWEEN ? AND ? ORDER BY turn_no,attempt_no,at`,
      session,
      session,
      from,
      through,
    );
    const decisions = await all(
      `SELECT at,data FROM life_log WHERE session=? AND kind='turn'
      AND (data->>'turn')::int BETWEEN ? AND ? ORDER BY seq`,
      session,
      from,
      through,
    );
    if (!frames.length) throw Error("所选轮次没有可比较的请求帧");
    const requests = frames.filter((f) => f.kind === "request"),
      responses = new Map(
        frames
          .filter((f) => f.kind === "response")
          .map((f) => [f.turn_no + "/" + f.attempt_no, JSON.parse(f.payload)]),
      );
    const details = requests.map((f) => {
      const request = JSON.parse(f.payload),
        response = responses.get(f.turn_no + "/" + f.attempt_no);
      const metrics = request.window?.tools,
        tools = request.body?.tools;
      const usage = response?.usage?.prompt_tokens;
      return {
        turn: f.turn_no,
        attempt: f.attempt_no,
        model: request.body?.model ?? null,
        policy: metrics?.policy ?? null,
        tools: metrics?.count ?? tools?.length ?? null,
        toolBytes: metrics?.bytes ?? (tools ? Buffer.byteLength(JSON.stringify(tools), "utf8") : null),
        shadow: metrics?.shadow ?? null,
        originalTools: metrics?.originalCount ?? null,
        originalBytes: metrics?.originalBytes ?? null,
        inputTokens: Number.isSafeInteger(usage) ? usage : null,
      };
    });
    const actions = decisions.map((row) => JSON.parse(row.data));
    const turns = new Set(requests.map((f) => f.turn_no)).size;
    const inputKnown = details.every((row) => row.inputTokens !== null);
    const finished = actions.at(-1)?.turn === requests.at(-1)?.turn_no ? decisions.at(-1)?.at : undefined;
    return {
      session,
      from,
      through: requests.at(-1)?.turn_no ?? from,
      turns,
      attempts: requests.length,
      retries: requests.length - turns,
      committed: actions.length,
      failedActions: actions.filter((a) => a.status === "failed").length,
      directoryTurns: actions.filter(a => {
        const args = a.modelArgs ?? a.args;
        return (a.modelName ?? a.name) === "look" &&
          (args?.area || args?.section || /(?:^|&)(?:area|section)=/.test(args?.step ?? ""));
      }).length,
      elapsedMs: finished === undefined || !requests.length ? null : finished - requests[0].at,
      inputTokens: inputKnown ? details.reduce((sum, row) => sum + row.inputTokens, 0) : null,
      requests: details,
    };
  }, true);
}
