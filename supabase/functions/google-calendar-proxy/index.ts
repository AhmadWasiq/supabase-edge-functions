// Follow this setup guide to integrate the Deno language server with your editor:
// https://deno.land/manual/getting_started/setup_your_environment
// This enables autocomplete, go to definition, etc.

// Setup type definitions for built-in Supabase Runtime APIs
import "jsr:@supabase/functions-js/edge-runtime.d.ts"

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.js';
import { decode } from "https://deno.land/std@0.168.0/encoding/base64.ts";

interface CalendarRequestBody {
  action: 'listEvents' | 'createEvent' | 'updateEvent' | 'deleteEvent'; // Add more actions as needed
  payload?: any; // Specific payload depends on the action
}

// Note: SUPABASE_URL and SUPABASE_ANON_KEY are automatically available
// in the Deno environment for Edge Functions.
// We need SUPABASE_SERVICE_ROLE_KEY to securely fetch the provider token.
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const ENCRYPTION_KEY_BASE64 = Deno.env.get("TOKEN_ENCRYPTION_KEY"); // Get from Supabase Vault

let cryptoKey: CryptoKey | null = null;

// --- Input Validation & Crypto Setup ---
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ENCRYPTION_KEY_BASE64) {
  console.error("Calendar Proxy Error: Missing critical environment variables (incl. TOKEN_ENCRYPTION_KEY).");
  // Consider returning an error response here or throwing an error to stop execution
  // return new Response(JSON.stringify({ error: "Internal server configuration error." }), { status: 500, headers: corsHeaders });
}

async function getCryptoKey(): Promise<CryptoKey> {
  if (cryptoKey) return cryptoKey;
  if (!ENCRYPTION_KEY_BASE64) {
      throw new Error("TOKEN_ENCRYPTION_KEY environment variable is not set.");
  }
  try {
      // Use decode from std library for Base64
      const keyData = decode(ENCRYPTION_KEY_BASE64);
      // Check key length for AES-256
      if (keyData.byteLength !== 32) {
           throw new Error("Invalid key length. TOKEN_ENCRYPTION_KEY must be a Base64 encoded 32-byte (256-bit) key.");
      }
      cryptoKey = await crypto.subtle.importKey(
          "raw",
          keyData,
          { name: "AES-GCM", length: 256 },
          true, // extractable
          ["encrypt", "decrypt"]
      );
      return cryptoKey;
  } catch (e) {
      console.error("Failed to import crypto key:", e);
      throw new Error(`Failed to initialize encryption key. ${e.message}`);
  }
}

// --- Decryption Function (AES-GCM) ---
async function decryptToken(encryptedTokenBase64: string): Promise<string> {
  if (!encryptedTokenBase64) {
      console.warn("decryptToken called with empty input.");
      return ""; // Or throw an error if an empty token is unexpected
  }
  const key = await getCryptoKey();

  try {
    const combined = decode(encryptedTokenBase64); // Use base64 decode from std
    if (combined.byteLength <= 12) {
        throw new Error("Invalid encrypted token format: too short.");
    }
    const iv = combined.slice(0, 12); // Standard GCM IV size is 12 bytes
    const ciphertext = combined.slice(12);

    const decryptedData = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv
      },
      key,
      ciphertext
    );

    return new TextDecoder().decode(decryptedData);
  } catch (error) {
    console.error("Decryption failed:", error);
    // Log more details if possible, but avoid logging sensitive data
    if (error instanceof DOMException && error.name === 'OperationError') {
        // This often indicates a bad key or corrupted data
        throw new Error("Failed to decrypt token: OperationError (likely incorrect key or data).");
    }
    throw new Error(`Failed to decrypt token: ${error.message}`);
  }
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  console.log("--- google-calendar-proxy function START ---"); // ADDED FOR DEBUGGING
  console.log(`Request Method: ${req.method}`); // ADDED FOR DEBUGGING
  // Log headers safely - avoid logging sensitive ones like Authorization directly in production
  try {
    const headersObject = {};
    for (const [key, value] of req.headers.entries()) {
      // Avoid logging potentially sensitive headers in production logs
      if (key.toLowerCase() !== 'authorization' && key.toLowerCase() !== 'cookie') { 
        headersObject[key] = value;
      }
    }
    console.log(`Request Headers (filtered): ${JSON.stringify(headersObject)}`); // ADDED FOR DEBUGGING
  } catch (e) {
    console.error("Error logging headers:", e);
  }

  console.log("Calendar Proxy: Received request."); // Log start

  try {
    // 1. Get User from JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      console.error("Calendar Proxy Error: Missing or invalid Authorization header.");
      throw new Error('Missing or invalid Authorization header');
    }
    const jwt = authHeader.split(' ')[1];
    console.log(`Calendar Proxy: Received JWT (first 10 chars): ${jwt.substring(0, 10)}...`);

    const supabaseClient = createClient(SUPABASE_URL!, Deno.env.get("SUPABASE_ANON_KEY")!); 
    console.log("Calendar Proxy: Attempting to get user from JWT...");
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      console.error("Calendar Proxy Error: Invalid JWT or user not found.", userError);
      // Log the specific error from Supabase auth
      const errorDetail = userError ? userError.message : 'User is null';
      return new Response(JSON.stringify({ error: `Unauthorized: ${errorDetail}` }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    console.log(`Calendar Proxy: Authenticated user ID: ${user.id}`);

    // 2. Get the request body
    let action: CalendarRequestBody['action'];
    let payload: CalendarRequestBody['payload'];
    try {
        const body = await req.json();
        action = body.action;
        payload = body.payload;
        if (!action) {
            throw new Error("Missing 'action' in request body.");
        }
    } catch (e) {
        console.error("Calendar Proxy Error: Failed to parse request body.", e);
        return new Response(JSON.stringify({ error: `Bad Request: ${e.message}` }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }
    console.log(`Calendar Proxy: Processing action '${action}' for user ${user.id}`);

    // 3. Retrieve and decrypt the user's Google token from the database
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!, {
        auth: {
            // Prevent storing user sessions on the admin client
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
        }
    });
    console.log(`Calendar Proxy: Fetching Google token record for user ${user.id}...`);
    const { data: tokenRecord, error: dbError } = await supabaseAdmin
      .from('google_oauth_tokens')
      .select('encrypted_access_token, encrypted_refresh_token, expires_at') // Select needed fields
      .eq('user_id', user.id)
      .maybeSingle(); // Use maybeSingle to handle null result gracefully

    if (dbError) {
        console.error(`Calendar Proxy: DB Error fetching token for user ${user.id}.`, dbError);
        return new Response(JSON.stringify({ error: `Database error: ${dbError.message}` }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    if (!tokenRecord) {
        // This is an expected case if the user hasn't connected Google yet
        console.log(`Calendar Proxy: No Google token record found for user ${user.id}. User needs to authenticate.`);
        return new Response(JSON.stringify({ error: 'Google account not connected.', code: 'GOOGLE_AUTH_REQUIRED' }), {
            status: 401, // Unauthorized or maybe 403 Forbidden, 401 seems appropriate
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    if (!tokenRecord.encrypted_access_token) {
        // This case indicates data inconsistency
        console.error(`Calendar Proxy: Token record found for user ${user.id}, but encrypted_access_token is missing or null.`);
        // Potentially log the record ID or user ID for investigation
        return new Response(JSON.stringify({ error: 'Stored access token is missing or invalid. Please reconnect Google account.' }), {
            status: 500, // Internal server error state
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    console.log(`Calendar Proxy: Token record found for user ${user.id}. Attempting to decrypt access token...`);
    let accessToken = "";
    try {
        accessToken = await decryptToken(tokenRecord.encrypted_access_token);
        console.log(`Calendar Proxy: Access token decrypted successfully for user ${user.id}.`);
    } catch (decryptionError) {
        console.error(`Calendar Proxy: Failed to decrypt access token for user ${user.id}.`, decryptionError);
        // Consider if the user should re-authenticate or if it's a server issue
        return new Response(JSON.stringify({ error: `Failed to decrypt token: ${decryptionError.message}` }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    // 4. TODO: Implement Token Refresh Logic
    const now = new Date();
    const expiresAt = tokenRecord.expires_at ? new Date(tokenRecord.expires_at) : null; // Handle potentially null expires_at

    // Check expiry only if expiresAt is valid
    if (expiresAt && now >= expiresAt) {
      console.warn(`Calendar Proxy: Access token for user ${user.id} may have expired (Expires: ${expiresAt.toISOString()}, Now: ${now.toISOString()}). Refresh logic needed.`);
      // --- Refresh Logic Placeholder ---
      // If refresh token exists:
      //   1. Decrypt refresh token.
      //   2. Call Google token endpoint (grant_type=refresh_token) using decrypted refresh token.
      //   3. Get new access token, potentially new refresh token, and expiry.
      //   4. Encrypt new tokens.
      //   5. Update the record in google_oauth_tokens table with new encrypted tokens and expiry.
      //   6. Update the 'accessToken' variable here.
      // If refresh fails or no refresh token:
      //   Return error requiring re-authentication.
      // --- End Placeholder ---

      // For now, return an error indicating expired token and need for refresh logic
       return new Response(JSON.stringify({ error: 'Access token expired and refresh logic not implemented. Re-authentication might be required.', code: 'TOKEN_EXPIRED' }), {
           status: 401, // Unauthorized due to expired token
           headers: { ...corsHeaders, 'Content-Type': 'application/json' },
       });
    } else if (!expiresAt) {
        console.warn(`Calendar Proxy: Token for user ${user.id} has no expiration date set. Assuming it's valid.`);
    }

    // 5. Perform Google Calendar API action based on request
    let googleApiResponse: Response | null = null;
    const googleApiBaseUrl = 'https://www.googleapis.com/calendar/v3';

    switch (action) {
      case 'listEvents': {
        const { calendarId = 'primary', timeMin, timeMax, maxResults = 50 } = payload || {};
        const params = new URLSearchParams({ maxResults: maxResults.toString() });
        if (timeMin) params.append('timeMin', timeMin); // Expecting ISO string
        if (timeMax) params.append('timeMax', timeMax); // Expecting ISO string

        console.log(`Calendar Proxy: Calling Google API listEvents for user ${user.id}`);
        googleApiResponse = await fetch(
          `${googleApiBaseUrl}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
          {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
            },
          }
        );
        console.log(`Calendar Proxy: Google API response status for listEvents: ${googleApiResponse?.status}`);
        break;
      }
      // TODO: Implement createEvent, updateEvent, deleteEvent cases
      // case 'createEvent': { ... }
      // case 'updateEvent': { ... }
      // case 'deleteEvent': { ... }
      default:
        throw new Error(`Unsupported calendar action: ${action}`);
    }

    // 6. Process and return Google API response
    if (!googleApiResponse) {
       throw new Error("Google API call was not made.");
    }

    const googleApiData = await googleApiResponse.json();

    if (!googleApiResponse.ok) {
      console.error(`Calendar Proxy: Google API Error (${googleApiResponse.status}) for action ${action}:`, googleApiData);
      // Forward the status code from Google API
      return new Response(JSON.stringify({ 
          error: `Google API Error: ${googleApiData?.error?.message || googleApiResponse.statusText}`, 
          details: googleApiData?.error?.errors 
      }), {
        status: googleApiResponse.status, // Important to forward the original status (e.g., 403)
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    console.log(`Calendar Proxy: Action ${action} successful for user ${user.id}`);
    return new Response(JSON.stringify(googleApiData), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error("Calendar Proxy Function General Error:", error);
    // Distinguish between auth errors and other errors
    const status = error.message.includes('Unauthorized') || error.message.includes('token not found') || error.message.includes('not connected') ? 401 : 500;
    return new Response(JSON.stringify({ error: error.message || 'Internal Server Error' }), {
      status: status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

/* To invoke locally:

  1. Run `supabase start` (see: https://supabase.com/docs/reference/cli/supabase-start)
  2. Make an HTTP request:

  curl -i --location --request POST 'http://127.0.0.1:0/functions/v1/google-calendar-proxy' \
    --header 'Authorization: Bearer ' \
    --header 'Content-Type: application/json' \
    --data '{"name":"Functions"}'

*/
