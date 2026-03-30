import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Environment variables (set as Supabase Secrets)
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
// We need Anon key here to initialize the client for getUser
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");

// CORS headers for all responses
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS', // Only POST needed
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // Ensure this is a POST request
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  // 1. Get parameters from request body and auth header
  let refreshToken: string | undefined;
  let userId: string | undefined;

  try {
    // Get user ID from the Authorization header (passed by supabase-js client)
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
       throw new Error('Missing or invalid Authorization header');
    }
    const jwt = authHeader.split(' ')[1];

    // Create a temporary client WITH ANON KEY to validate JWT and get user
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
        throw new Error('Supabase URL or Anon Key missing in environment variables for JWT validation.');
    }
    const supabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
       console.error("Error getting user from JWT:", userError);
       throw new Error(`Invalid JWT or user not found: ${userError?.message || 'Unknown auth error'}`);
    }
    userId = user.id; // Get user ID from validated JWT

    // Get refresh token from body
    const body = await req.json();
    refreshToken = body.refresh_token;

    if (typeof refreshToken !== 'string') {
      throw new Error('Missing or invalid parameter: refresh_token (string) is required.');
    }
  } catch (error) {
    console.error("Error parsing request:", error);
    return new Response(JSON.stringify({ error: `Bad Request: ${error.message}` }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  // 2. Store the refresh token in the database
  try {
    // Create Supabase Admin Client (Needed for Vault and privileged writes)
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);

    // 4. Store the refresh token in Supabase Vault
    console.log(`Storing refresh token in Vault for user: ${userId}`);
    const secretName = `google_refresh_token_${userId}`;

    const { data: secretData, error: vaultError } = await supabaseAdmin
      .from('vault.secrets')
      .insert({
          name: secretName,
          secret: refreshToken,
          description: `Google OAuth Refresh Token for user ${userId}`
       })
      .select('id')
      .single();

    let refreshTokenSecretId: string;
    if (vaultError) {
       if (vaultError.code === '23505') { // unique_violation
            console.warn(`Vault secret named '${secretName}' already exists. Fetching existing ID.`);
            const { data: existingSecret, error: fetchError } = await supabaseAdmin
                .from('vault.secrets')
                .select('id')
                .eq('name', secretName)
                .single();

           if (fetchError || !existingSecret) {
                console.error('Error fetching existing secret ID after unique violation:', fetchError);
                throw new Error(`Vault error: Failed to get secret ID even after potential unique violation.`);
           }
           refreshTokenSecretId = existingSecret.id; // Use the existing secret's ID
       } else {
          console.error('Error storing token in Vault:', vaultError);
          throw new Error(`Vault error: ${vaultError?.message || 'Failed to store secret'}`);
       }
    } else if (secretData) {
        refreshTokenSecretId = secretData.id;
    } else {
        // Should not happen if insert succeeded without error and returned data
        throw new Error('Vault insert succeeded but no secret ID returned.');
    }
    console.log(`Using Vault secret ID: ${refreshTokenSecretId}`);

    // 5. Upsert the user_oauth_tokens table
    console.log(`Upserting user_oauth_tokens table for user: ${userId}`);
    const { error: upsertError } = await supabaseAdmin
      .from('user_oauth_tokens')
      .upsert(
        {
          user_id: userId!,
          provider: 'google',
          refresh_token_secret_id: refreshTokenSecretId,
          updated_at: new Date().toISOString()
        },
        {
          onConflict: 'user_id, provider',
        }
       );

    if (upsertError) {
       console.error('Error upserting user_oauth_tokens:', upsertError);
       throw new Error(`Database error: ${upsertError.message}`);
    }

    console.log(`Successfully stored/updated token reference for user: ${userId}`);

  } catch (error) {
    console.error("Error storing refresh token:", error);
    return new Response(JSON.stringify({ error: 'Error storing refresh token' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  // 3. Return a response indicating success
  return new Response(JSON.stringify({ message: 'Refresh token stored successfully' }), {
    status: 200,
    headers: corsHeaders
  });
}); 