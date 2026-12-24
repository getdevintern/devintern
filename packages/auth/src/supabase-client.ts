import { createClient } from "@supabase/supabase-js";

import type { SupabaseAuthConfig } from "./types";

/** Create a Supabase client configured for CLI PKCE auth (no persisted browser session). */
export function createSupabaseClient(config: SupabaseAuthConfig) {
  return createClient(config.url, config.publishableKey, {
    auth: {
      flowType: "pkce",
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}
