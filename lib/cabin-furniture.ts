import { z } from "zod";
import type { State } from "../content/initial";
import { arrangeFurniture } from "./cabin-store";

export const moveSchema = z.object({
  operation: z.enum(["add", "move", "remove"]),
  kind: z.enum(["bed", "desk", "computer", "plant", "lamp", "shelf", "chair","alarm"]).optional(),
  id: z.string().max(60).optional(),
  x: z.number().min(4).max(96).optional(),
  y: z.number().min(35).max(99).optional(),
});
export async function arrange(state:State,raw:unknown) {
  if(raw==null) throw new z.ZodError([{code:"invalid_type",expected:"object",path:["move"],message:"整理小屋需要指定操作和家具"}]);
  return arrangeFurniture(state,moveSchema.parse(raw));
}
