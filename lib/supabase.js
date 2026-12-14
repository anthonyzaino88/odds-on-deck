// Server-side Supabase client for public SSR / ISR reads.
// Same secret as supabaseAdmin, but GET fetches are tagged + revalidated
// so pages are not forced dynamic. Mutations and live APIs should import
// supabaseAdmin from lib/supabase-admin.js instead.
// Do not import this from a 'use client' module.

import 'server-only'

export {
  isSupabaseAdminConfigured,
  isUsableSupabase,
} from './supabase-admin-key.js'
export { supabasePublic as supabase } from './supabase-admin.js'
