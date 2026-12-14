"use client";
import { useSiteCopy } from "./site-copy";
import { formatText } from "../config/options";
import { useEffect, useMemo, useState } from "react";
import type { PublicHome } from "../content/initial";
import { readingOutcome, sourceNames, videoPart, type GameActivity, type PublicActivity } from "../content/activity";
import { positionAt, puzzleFrames } from "../lib/games";
import { programFrame, programRows, type Part, type Program } from "../content/site";
import { Button, Flex, Grid, Icon, Image, Link, Paragraph, Progress, Stack, Text, Title } from "./yuki";

const cols = "ABCDEFGHI";
export function Board({ board, chess, last }: { board: string[]; chess: boolean; last?: string }) {
  const copy=useSiteCopy();
  const tiles: Record<string, string> = {
    "#": copy.puzzleWall,
    "@": copy.puzzlePlayer,
    "+": copy.playerOnGoal,
    $: copy.puzzleBox,
    ".": copy.puzzleGoal,
    "*": copy.boxOnGoal,
    " ": copy.puzzleFloor,
  };
  return (
    <Grid
      columns={(board[0]?.length || 1) + (chess ? 1 : 0)}
      gap="0"
      className={"board " + (chess ? "chess" : "boxes")}
      role="img"
      aria-label={(chess ? copy.chessBoard : copy.puzzleBoard) + " " + board.join(" / ")}
    >
      {chess &&
        ["", ...cols].map((col, i) => (
          <Text className="axis" key={"col" + i}>
            {col}
          </Text>
        ))}
      {board.flatMap((row, r) => [
        ...(chess
          ? [
              <Text className="axis" key={"row" + r}>
                {r + 1}
              </Text>,
            ]
          : []),
        ...[...row].map((v, c) => {
          const pos = String.fromCharCode(65 + c) + (r + 1);
          return (
            <Text
              key={pos}
              title={pos + " " + (chess ? ({ X: copy.blackStone, O: copy.whiteStone }[v] ?? copy.emptyCell) : tiles[v])}
              data-piece={chess ? v : tiles[v]}
              data-last={pos === last || undefined}
              className="tile"
            >
              {chess
                ? v === "X"
                  ? "●"
                  : v === "O"
                    ? "○"
                    : "·"
                : ({ "#": "▧", $: "□", "@": "我", "*": "▣", "+": "我", ".": "·" }[v] ?? " ")}
            </Text>
          );
        }),
      ])}
    </Grid>
  );
}
function GameReplay({ entry, initial }: { entry: GameActivity; initial?: number }) {
  const copy = useSiteCopy();
  const { game, replay } = entry;
  const chess = game.kind === "gomoku";
  const frames = useMemo(() => replay && puzzleFrames(replay), [replay]);
  const total = chess ? game.moves.length : replay?.moves.length ?? 0;
  // Follow live play until the visitor chooses a particular frame.
  const [cursor, setCursor] = useState(initial);
  const [playing, setPlaying] = useState(false);
  const index = Math.min(cursor ?? total, total);
  const latest = index === total;
  const move = chess ? game.moves[index - 1] : undefined;
  const board = latest ? game.board : chess ? positionAt(game.moves, index, game.board) : frames![index].board;
  const steps = game.steps - total + index;
  const input = replay?.moves[index - 1];
  const direction = input && ({ left: "左", right: "右", up: "上", down: "下" }[input] ?? input);
  const feedback = latest && entry.moved === false ? game.feedback :
    move ? formatText(copy.lastMove, { stone: move.stone, cell: move.cell }) :
    !index && total ? (steps ? "从这里继续。" : "开局。") :
    direction ? "向" + direction + (frames?.[index].pushed ? "推了一格箱子。" : "走了一格。") : game.feedback;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      setCursor(index + 1);
      if (index + 1 >= total) setPlaying(false);
    }, 850);
    return () => clearTimeout(timer);
  }, [playing, index, total]);
  function seek(step: number) {
    setPlaying(false);
    setCursor(step === total ? undefined : step);
  }
  return (
    <Stack className="game-replay" gap="3">
      <Board board={board} chess={chess} last={move?.cell} />
      <Flex justify="between" align="center" wrap gap="2">
        <Text strong>{chess ? formatText(copy.chessMoveCount, { moves: steps }) :
          formatText(copy.puzzleLevel, { level: game.level }) + " · " + formatText(copy.stepsTaken, { count: steps })}</Text>
        <Text tone="secondary">{latest ? game.result || (game.paused ? copy.pausedGame : chess ? copy.blackToMove : "") : "回放中"}</Text>
      </Flex>
      {total > 0 && (
        <>
          <Flex align="center" gap="3">
            <input type="range" aria-label="对局回放进度" min={0} max={total} value={index}
              onChange={event => seek(Number(event.target.value))} />
            <Text size="sm">{index} / {total}</Text>
          </Flex>
          <Flex gap="2" justify="center" wrap>
            <Button variant="outline" disabled={!index} onClick={() => seek(index - 1)}>上一步</Button>
            <Button variant="outline" onClick={() => {
              if (latest) setCursor(0);
              setPlaying(!playing);
            }}>{playing ? "暂停回放" : latest ? "从头回放" : "继续回放"}</Button>
            <Button variant="outline" disabled={latest} onClick={() => seek(index + 1)}>下一步</Button>
          </Flex>
        </>
      )}
      <Paragraph>{feedback}</Paragraph>
    </Stack>
  );
}
export function ActivityDetail({ item, labelled = false }: { item: PublicActivity; labelled?: boolean }) {
  const copy=useSiteCopy();
  const e = item.detail;
  if (!e) return <Paragraph tone="secondary">{copy.summaryOnly}</Paragraph>;
  return (
    <Stack gap="4">
      {e.kind === "draw" && e.art && e.title && (
        <Stack gap="2"><Text strong>{e.title}</Text><Image src={"/picture/"+e.art} alt={e.title} fit="contain" width="100%" preview /></Stack>
      )}
      {e.kind === "game" && <GameReplay key={item.id} entry={e} initial={item.replayAt} />}
      {e.kind === "reading" && (
        <>
          <Text className="eyeline">
            {sourceNames[e.source]}　/　{readingOutcome(e,copy)}
            {e.page &&
              (videoPart(e)
                ? "　·　第 " + e.page + " P"
                : "　·　第 " + e.page + " 页")}
            {e.offset !== undefined && ["subtitles", "storyboard_viewed"].includes(e.level)
              ? "　·　第 " + (e.offset + 1) + (e.nextOffset && e.nextOffset > e.offset + 1 ? "–" + e.nextOffset : "") + (e.level === "subtitles" ? " 句" : " 张") + (e.atEnd ? copy.readingEnd : "")
              : ""}
          </Text>
          {e.coverage && <Text size="sm" tone="secondary">{e.coverage}</Text>}
          {e.filteredCount !== undefined && <Text size="sm" tone="secondary">{formatText(copy.filteredComments, {count:e.filteredCount})}</Text>}
          {e.action === "archive" && (
            <Text size="sm" tone="secondary">
              {copy.legacyBookmark}
            </Text>
          )}
          {e.items.map((i, index) => (
            <Stack gap="2" key={i.id + "-" + index}>
              <Link className="source-title" href={i.url} external>
                {i.title || i.id}
              </Link>
              {i.body && (!e.status || e.status === "ok") && <Paragraph className="excerpt">{i.body}</Paragraph>}
              {i.image && <Image alt={i.title} src={i.image} fit="contain" width="100%" preview />}
            </Stack>
          ))}
          {!!e.comments?.length && (
            <Stack gap="2">
              <Text strong>{copy.discussionTitle}</Text>
              {e.comments.map((c) => (
                <Paragraph key={c.id} className="quote">
                  <Text size="xs">#{c.id}　</Text>
                  {c.text}
                </Paragraph>
              ))}
            </Stack>
          )}
        </>
      )}
      {"description" in e && (!labelled || e.description !== item.label) && <Paragraph>{e.description}</Paragraph>}
      {item.remark && <Paragraph className="personal-note">「{item.remark}」</Paragraph>}
    </Stack>
  );
}
export function Interactive({ program, home, bind }: { program: Program; home: PublicHome; bind?: string }) {
  const copy=useSiteCopy();
  const rows = programRows(program, home, bind);
  const [cursor, setCursor] = useState(program.start === "first" ? 0 : Math.max(0, rows.length - 1));
  if (!rows.length) return <Text tone="secondary">{copy.noRecords}</Text>;
  const frame = programFrame(rows, cursor, program.source === "moves");
  function render(p: Part, key: string): React.ReactNode {
    if (p.when && !frame.fields[p.when]) return null;
    const children = p.children?.map((c, i) => render(c, key + "-" + i)),
      value = p.field ? frame.fields[p.field] : p.text;
    switch (p.ui) {
      case "Row":
        return (
          <Flex key={key} align="center" gap="3" wrap>
            {children}
          </Flex>
        );
      case "Stack":
        return (
          <Stack key={key} gap="3">
            {children}
          </Stack>
        );
      case "Title":
        return (
          <Title level={3} key={key}>
            {value}
          </Title>
        );
      case "Text":
        return <Paragraph key={key}>{value}</Paragraph>;
      case "Image":
        return value ? (
          <Image key={key} src={value} alt={frame.fields.title || ""} fit="contain" width="100%" preview />
        ) : null;
      case "Board":
        return <Board key={key} board={frame.board!} chess last={frame.fields.cell} />;
      case "Progress":
        return <Progress key={key} value={frame.cursor + 1} max={rows.length} label={copy.progressLabel} />;
      case "Button": {
        const target = frame.cursor + (p.step ?? 0);
        return (
          <Button
            key={key}
            disabled={target < 0 || target >= rows.length}
            variant="outline"
            onClick={() => setCursor(target)}
          >
            {p.text}
          </Button>
        );
      }
    }
  }
  return (
    <Stack aria-label={program.purpose} className="interactive" gap="2">
      {render(program.view, "root")}
    </Stack>
  );
}
