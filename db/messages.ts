export type ChatLine = {
  id: string;
  peer: string;
  made: number;
  side: "in" | "out";
  body: string;
  art: string | null;
  reply_to: string | null;
  voice?: number;
  seq: number;
  batch_id: string | null;
  handled_at: number | null;
  image_count: number;
  qq_index: string | null;
  quoted_ref: string | null;
  quoted_text: string | null;
  withheld?: number;
  withdrawn?: number;
};
