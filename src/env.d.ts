// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
interface Env {
  DISCORD_APPLICATION_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
}
