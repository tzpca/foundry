export type AppConfig = {
  dataDir: string;
  port: number;
  host: string;
  secureCookies: boolean;
  clock?: () => Date;
};

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const portRaw = env.FOUNDRY_PORT ?? "3000";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("FOUNDRY_PORT must be an integer between 1 and 65535");
  }
  return {
    dataDir: env.FOUNDRY_DATA_DIR && env.FOUNDRY_DATA_DIR.length > 0 ? env.FOUNDRY_DATA_DIR : "data",
    port,
    host: env.FOUNDRY_HOST && env.FOUNDRY_HOST.length > 0 ? env.FOUNDRY_HOST : "127.0.0.1",
    secureCookies: envFlag(env.FOUNDRY_SECURE_COOKIES, false),
  };
}

export function requireDemoPassword(env: NodeJS.ProcessEnv = process.env): string {
  const password = env.FOUNDRY_DEMO_PASSWORD;
  if (!password) {
    throw new Error("FOUNDRY_DEMO_PASSWORD is not set. Seed requires a demo password and will not use a default.");
  }
  if (password.length < 12) {
    throw new Error("FOUNDRY_DEMO_PASSWORD must be at least 12 characters.");
  }
  return password;
}

export function requireNewUserPassword(env: NodeJS.ProcessEnv = process.env): string {
  const password = env.FOUNDRY_NEW_USER_PASSWORD;
  if (!password) {
    throw new Error("FOUNDRY_NEW_USER_PASSWORD is not set.");
  }
  if (password.length < 12) {
    throw new Error("FOUNDRY_NEW_USER_PASSWORD must be at least 12 characters.");
  }
  return password;
}
