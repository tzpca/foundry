export type Clock = {
  now: () => Date;
  today: () => string;
};

export function systemClock(): Clock {
  return {
    now: () => new Date(),
    today: () => new Date().toISOString().slice(0, 10),
  };
}

export function fixedClock(isoDate: string, isoDateTime?: string): Clock {
  const instant = isoDateTime ?? `${isoDate}T12:00:00.000Z`;
  return {
    now: () => new Date(instant),
    today: () => isoDate,
  };
}

export function isoNow(clock: Clock): string {
  return clock.now().toISOString();
}
