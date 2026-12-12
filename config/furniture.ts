export const roomCapacity = 18;

export const furniture = {
  bed: { name: "床", width: 39, x: 24, y: 84 },
  desk: { name: "书桌", width: 27, x: 76, y: 85 },
  computer: { name: "电脑", width: 13, x: 76, y: 62.5 },
  plant: { name: "绿植", width: 9, x: 36, y: 79 },
  lamp: { name: "落地灯", width: 7, x: 84, y: 83 },
  shelf: { name: "书架", width: 16, x: 14, y: 77 },
  chair: { name: "椅子", width: 9, x: 70, y: 90 },
  alarm: { name: "床头闹钟", width: 7, x: 7, y: 61 },
} as const;
