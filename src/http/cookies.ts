export function sessionCookieName(slug: string): string {
  return `foundry_session_${slug}`;
}

export function cookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure,
    path: "/",
  };
}
