import { useSiteCopy } from "../site-copy";
import { numbers } from "../../config/numbers";
import { links } from "../../config/links";
import { formatText } from "../../config/options";
import { furniture, hourOf, type PublicHome, type RoomItem } from "../../content/initial";
import { CabinInventory, CabinMarkers } from "../cabin";
import { Flex, Icon, Image, Typography } from "../yuki";

function BedsideClock({ item, hour, minute }: { item: RoomItem; hour: number; minute: number }) {
  const copy=useSiteCopy();
  const time = [hour, minute].map((n) => String(n).padStart(2, "0")).join(":");
  return (
    <span
      className="furniture room-alarm"
      style={{ left: item.x + "%", top: item.y + "%", width: furniture.alarm.width + "%" }}
      role="img"
      aria-label={formatText(copy.alarmTime, {time})}
    >
      <Image src={links.defaults.roomAssets + "alarm-face.webp"} width="100%" alt="" preview={false} />
      <span className="alarm-hand hour-hand" style={{ transform: `rotate(${(hour % 12) * 30 + minute / 2}deg)` }} />
      <span className="alarm-hand minute-hand" style={{ transform: `rotate(${minute * 6}deg)` }} />
      <span className="alarm-pin" />
    </span>
  );
}
export function Room({ home, now }: { home: PublicHome; now: number }) {
  const n=numbers.read(home.config), destinations=links.read(home.config), copy=useSiteCopy();
  const hour = hourOf(now), minute = new Date(now).getUTCMinutes();
  const asleep = home.mode === "asleep",
    night = hour < n.nightEndsHour || hour >= n.nightStartsHour,
    inBed = asleep || home.inBed,
    bed = home.room.find((o) => o.kind === "bed");
  return (
    <Typography as="figure" className="room-print">
      <div className="room-canvas">
        <Flex className="room-scene" role="img" aria-label={copy.roomDescription}>
          <Image
            className="room-bg"
            src={night ? destinations.roomNight : destinations.roomDay}
            width="100%"
            height="100%"
            alt=""
            preview={false}
          />
          {home.room.map((o) => o.kind === "alarm" ?
            <BedsideClock key={o.id} item={o} hour={hour} minute={minute} /> : (
            <Image
              key={o.id}
              className="furniture"
              src={links.defaults.roomAssets + (inBed && o.id === bed?.id ? (asleep?"asleep":"in-bed") : o.kind) + ".webp"}
              alt={inBed && o.id===bed?.id ? (asleep?copy.asleepAlt:copy.inBedAlt) : furniture[o.kind].name}
              width={furniture[o.kind].width + "%"}
              style={{ left: o.x + "%", top: o.y + "%", zIndex: o.kind === "computer" ? 99 : Math.round(o.y) }}
              preview={false}
            />
          ))}
          {(!inBed || !bed) && (
            <Image
              className="furniture resident"
              src={links.defaults.roomAssets + "resident.webp"}
              alt={copy.residentAlt}
              width={n.roomPortraitPercent + "%"}
              preview={false}
            />
          )}
        </Flex>
        {home.cabin && <CabinMarkers items={home.cabin} />}
      </div>
      <Typography as="figcaption">
        <Icon name={night ? "moon" : "sun"} size={15} /> {copy.roomCaption}
      </Typography>
      {!!home.cabin?.length && <CabinInventory items={home.cabin} />}
    </Typography>
  );
}
