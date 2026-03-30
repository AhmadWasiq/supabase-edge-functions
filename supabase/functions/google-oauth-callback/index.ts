// Follow this setup guide to integrate the Deno language server with your editor:
// https://deno.land/manual/getting_started/setup_your_environment
// This enables autocomplete, go to definition, etc.

// Setup type definitions for built-in Supabase Runtime APIs
import "jsr:@supabase/functions-js/edge-runtime.d.ts"

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.js';
import { encode } from "https://deno.land/std@0.168.0/encoding/base64.ts";

// --- Environment Variables --- Needed by this function
const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID"); // Should match VITE_GOOGLE_CLIENT_ID in frontend .env
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const ENCRYPTION_KEY_BASE64 = Deno.env.get("TOKEN_ENCRYPTION_KEY"); // Get from Supabase Vault

let cryptoKey: CryptoKey | null = null;

// --- Input Validation & Crypto Setup ---
if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ENCRYPTION_KEY_BASE64) {
  console.error("OAuth Callback Error: Missing critical environment variables (incl. TOKEN_ENCRYPTION_KEY).");
}

async function getCryptoKey(): Promise<CryptoKey> {
  if (cryptoKey) return cryptoKey;
  if (!ENCRYPTION_KEY_BASE64) {
      throw new Error("TOKEN_ENCRYPTION_KEY environment variable is not set.");
  }
  try {
      // The key must be securely managed and match the expected format for AES-GCM (e.g., 256-bit)
      const keyData = Uint8Array.from(atob(ENCRYPTION_KEY_BASE64), c => c.charCodeAt(0));
      cryptoKey = await crypto.subtle.importKey(
          "raw",
          keyData,
          { name: "AES-GCM", length: 256 },
          true, // whether the key is extractable (false is generally safer)
          ["encrypt", "decrypt"]
      );
      return cryptoKey;
  } catch (e) {
      console.error("Failed to import crypto key:", e);
      throw new Error("Failed to initialize encryption key. Ensure TOKEN_ENCRYPTION_KEY is a valid Base64 encoded AES-256 key.");
  }
}

// --- Encryption Function (AES-GCM) ---
async function encryptToken(token: string): Promise<string> {
  if (!token) return ""; // Handle null/empty tokens
  const key = await getCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV is recommended for AES-GCM
  const encodedToken = new TextEncoder().encode(token);

  const encryptedData = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv,
    },
    key,
    encodedToken
  );

  // Combine IV and ciphertext, encode as base64 for storage
  const combined = new Uint8Array(iv.length + encryptedData.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encryptedData), iv.length);
  
  return encode(combined); // Use base64 encode
}

serve(async (req) => {
  // Log immediately upon entry
  console.log(`+++ GOOGLE OAUTH CALLBACK HANDLER ENTRY POINT. Method: ${req.method} +++`); 

  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  console.log("OAuth Callback: Received request.");

  try {
    console.log("+++ Entering main try block +++"); // Log entry into try block
    
    // 1. Get User from JWT (essential to link tokens)
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new Error('Missing or invalid Authorization header. User must be logged in.');
    }
    const jwt = authHeader.split(' ')[1];
    const supabaseClient = createClient(SUPABASE_URL!, Deno.env.get("SUPABASE_ANON_KEY")!); 
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      console.error("OAuth Callback Error: Invalid JWT or user not found", userError);
      return new Response(JSON.stringify({ error: 'Unauthorized: Invalid JWT or user session.' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    console.log(`OAuth Callback: Authenticated user ID: ${user.id}`);

    // 2. Get authorization code from request body
    const { code, redirect_uri } = await req.json(); 
    if (!code) {
      throw new Error('Missing authorization code in request body.');
    }
    if (!redirect_uri) {
      // Redirect URI used in the initial request MUST be sent for token exchange
      console.warn('OAuth Callback Warning: redirect_uri missing from request body. Using default.')
      // Attempt to reconstruct or use a default - THIS MUST MATCH THE ONE SENT TO GOOGLE INITIALLY
      // For robustness, the frontend should send the exact redirect_uri it used.
      // Fallback example (less reliable):
      // const inferredRedirectUri = `${req.headers.get('x-forwarded-proto') || 'http'}://${req.headers.get('host')}/google-oauth-callback`;
      // redirect_uri = inferredRedirectUri; 
       throw new Error('Missing redirect_uri in request body.'); // Make it mandatory
    }

    console.log(`OAuth Callback: Received code for user ${user.id}. Exchanging for tokens...`);

    // 3. Exchange code for tokens with Google
    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        code: code,
        client_id: GOOGLE_CLIENT_ID!,
        client_secret: GOOGLE_CLIENT_SECRET!,
        redirect_uri: redirect_uri, // Must match the URI used in the initial auth request
        grant_type: 'authorization_code',
      }),
    });

    const tokenData = await response.json();

    if (!response.ok) {
      console.error("OAuth Callback Error: Google token exchange failed.", tokenData);
      throw new Error(`Google token exchange failed: ${tokenData.error_description || tokenData.error || 'Unknown error'}`);
    }

    console.log(`OAuth Callback: Tokens received for user ${user.id}. Access token type: ${tokenData.token_type}`);

    // 4. Prepare token data for storage
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token; // May not always be present, especially on re-authentication
    const expiresIn = tokenData.expires_in; // Seconds
    const scopes = tokenData.scope.split(' '); // Scopes granted by the user
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

    // 5. Encrypt tokens (using placeholder)
    const encryptedAccessToken = await encryptToken(accessToken);
    const encryptedRefreshToken = refreshToken ? await encryptToken(refreshToken) : null;

    // 6. Store tokens in the database using Admin client
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);

    console.log(`OAuth Callback: Storing tokens for user ${user.id}...`);

    // Upsert based on user_id to handle re-connections
    const { error: dbError } = await supabaseAdmin
      .from('google_oauth_tokens')
      .upsert({
        user_id: user.id,
        encrypted_access_token: encryptedAccessToken,
        encrypted_refresh_token: encryptedRefreshToken,
        expires_at: expiresAt,
        scopes: scopes,
        updated_at: new Date().toISOString() // Explicitly set updated_at
      }, { onConflict: 'user_id' });

    if (dbError) {
      console.error("OAuth Callback Error: Failed to store tokens in DB.", dbError);
      throw new Error(`Database error storing tokens: ${dbError.message}`);
    }

    console.log(`OAuth Callback: Tokens stored successfully for user ${user.id}.`);

    // 7. Return success response to frontend
    console.log("+++ Returning success response +++"); // Log before returning success
    return new Response(JSON.stringify({ success: true, message: 'Google account connected successfully.' }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    // Log any error caught in the main try block
    console.error("--- ERROR CAUGHT IN google-oauth-callback ---:", error);
    console.error(`Error Message: ${error.message}`);
    console.error(`Error Stack: ${error.stack}`); // Log stack trace if available
    
    return new Response(JSON.stringify({ 
      success: false, 
      error: error.message || 'Internal Server Error' 
    }), {
      status: 500, // Or appropriate error code
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

/* To invoke locally:

  1. Run `supabase start` (see: https://supabase.com/docs/reference/cli/supabase-start)
  2. Make an HTTP request:

  curl -i --location --request POST 'http://127.0.0.1:0/functions/v1/google-oauth-callback' \
    --header 'Authorization: Bearer ' \
    --header 'Content-Type: application/json' \
    --data '{"name":"Functions"}'

*/
