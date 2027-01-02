import { DateTime, Schedule, Stream } from "effect";
import { Atom } from "effect/reactivity";
import { sessionAtom } from "@/session/owner";
import { type Day, dayAt, phoneTimeZone } from "./contract";

const minuteAtom = Atom.make(Stream.fromEffectSchedule(DateTime.now, Schedule.fixed("1 minute")));

export const bogotaTodayAtom = Atom.make((get): Day => {
  get(minuteAtom);

  return dayAt({ instant: DateTime.nowUnsafe(), timeZone: "America/Bogota" });
});

export const todayAtom = Atom.make((get): Day => {
  const session = get(sessionAtom);

  get(minuteAtom);

  return dayAt({
    instant: DateTime.nowUnsafe(),
    timeZone: "user" in session ? session.user.timeZone : phoneTimeZone(),
  });
});
