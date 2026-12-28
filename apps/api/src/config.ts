import { z } from 'zod';

try {
  process.loadEnvFile(new URL('../../../.env', import.meta.url));
} catch {
  // Production supplies real environment variables; there is no .env file.
}

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    PORT: z.coerce.number().int().default(4000),
    APP_TIMEZONE: z.string().default('Asia/Dhaka'),
    APP_ORIGIN: z.string().default('http://localhost:5173'),
    SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    // 'none' (with Secure) is required when the web app is served from a different site.
    COOKIE_SAMESITE: z.enum(['strict', 'none']).default('strict'),
    DEMO_DATA: z.enum(['true', 'false']).default('false'),
    SEED_PASSWORD: z.string().min(8).default('Demo@12345'),
    NODE_ENV: z.string().default('development'),
  })
  .parse(process.env);

export const config = {
  databaseUrl: env.DATABASE_URL,
  port: env.PORT,
  timezone: env.APP_TIMEZONE,
  origins: env.APP_ORIGIN.split(',').map((o) => o.trim()),
  sessionTtlMs: env.SESSION_TTL_HOURS * 3_600_000,
  trustProxy: env.TRUST_PROXY === 'true',
  cookieSameSite: env.COOKIE_SAMESITE,
  demoData: env.DEMO_DATA === 'true',
  seedPassword: env.SEED_PASSWORD,
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
};
