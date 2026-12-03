import { z } from 'zod';
import { buildAuthConfig, type AuthConfig } from './mcp/auth.js';

const schema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_KEY: z.string().min(10),
  SUPABASE_BUCKET: z.string().default('media-out'),
  CRON_SECRET: z.string().optional().default(''),
  // Listă JSON de tokenuri cu permisiuni, vezi README. Gol = doar CRON_SECRET.
  MCP_TOKENS: z.string().optional().default(''),
  // 'true' = pornește fără niciun token și în producție. Doar dacă e intenționat.
  MCP_ALLOW_UNAUTHENTICATED: z.string().optional().default(''),
  PORT: z.coerce.number().default(10000),
  MAX_DOWNLOAD_BYTES: z.coerce.number().default(209_715_200),
  JOB_TIMEOUT_MS: z.coerce.number().default(300_000),
  SIGNED_URL_TTL_S: z.coerce.number().default(604_800),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Nu logăm valorile, doar cheile lipsă/invalide.
  console.error('[config] env invalid:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

// Tokenurile acceptate pe /api/mcp (CRON_SECRET și MCP_TOKENS). O configurare
// greșită oprește pornirea, la fel ca un env invalid mai sus, în loc să servească
// cereri cu permisiuni ghicite.
function loadAuth(): AuthConfig {
  try {
    return buildAuthConfig({
      CRON_SECRET: config.CRON_SECRET,
      MCP_TOKENS: config.MCP_TOKENS,
      MCP_ALLOW_UNAUTHENTICATED: config.MCP_ALLOW_UNAUTHENTICATED,
      NODE_ENV: process.env.NODE_ENV,
      RENDER: process.env.RENDER,
    });
  } catch (e) {
    // Mesajele din mcp/auth.ts nu conțin niciodată valoarea unui token.
    console.error('[config] auth invalid:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

export const authConfig = loadAuth();

// Dimensiuni target per format.
export const FORMAT_DIMS: Record<string, { w: number; h: number }> = {
  story: { w: 1080, h: 1920 },
  reel: { w: 1080, h: 1920 },
  feed_4_5: { w: 1080, h: 1350 },
  feed_1_1: { w: 1080, h: 1080 },
  feed_16_9: { w: 1920, h: 1080 },
};

export const FONT_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
export const FONT_REGULAR = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
export const TMP_DIR = '/tmp';
