/// <reference types="jsr:@supabase/functions-js/edge-runtime.d.ts" />

// Follow this setup guide to integrate the Deno language server with your editor:
// https://deno.land/manual/getting_started/setup_your_environment
// It follows the CLI setup documentation for Edge Functions:
// https://supabase.com/docs/functions/local-development

// Setup type definitions for built-in Supabase Runtime APIs
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders } from '../_shared/cors.js';
import { decode, encode } from 'https://deno.land/std@0.168.0/encoding/base64.ts';

// Define interfaces for expected request bodies
interface GmailRequestBody {
  action: 'listMessages' | 'getMessage' | 'sendMessage' | 'markAsRead' | 'getAttachment'; // Add more actions
  payload?: any; // Payload structure depends on the action
}

// --- Environment Variables ---
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const ENCRYPTION_KEY_BASE64 = Deno.env.get("TOKEN_ENCRYPTION_KEY"); // Get from Supabase Vault
// Also need Google Client ID/Secret if implementing refresh logic here
const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID"); 
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET");

let cryptoKey: CryptoKey | null = null;

// --- Input Validation & Crypto Setup ---
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ENCRYPTION_KEY_BASE64 || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
  console.error("Gmail Proxy Error: Missing critical environment variables (incl. TOKEN_ENCRYPTION_KEY, GOOGLE_CLIENT_ID/SECRET).");
}

async function getCryptoKey(): Promise<CryptoKey> {
  if (cryptoKey) return cryptoKey;
  if (!ENCRYPTION_KEY_BASE64) {
      throw new Error("TOKEN_ENCRYPTION_KEY environment variable is not set.");
  }
  try {
      const keyData = Uint8Array.from(atob(ENCRYPTION_KEY_BASE64), c => c.charCodeAt(0));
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
      throw new Error("Failed to initialize encryption key. Ensure TOKEN_ENCRYPTION_KEY is a valid Base64 encoded AES-256 key.");
  }
}

// --- Encryption Function (Placeholder - needed for refresh token update) ---
async function encryptToken(token: string): Promise<string> {
  if (!token) return ""; 
  const key = await getCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12)); 
  const encodedToken = new TextEncoder().encode(token);
  const encryptedData = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, encodedToken);
  const combined = new Uint8Array(iv.length + encryptedData.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encryptedData), iv.length);
  return encode(combined);
}

// --- Decryption Function (AES-GCM) ---
async function decryptToken(encryptedTokenBase64: string): Promise<string> {
  if (!encryptedTokenBase64) return "";
  const key = await getCryptoKey();
  try {
    const combined = decode(encryptedTokenBase64); 
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    const decryptedData = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, ciphertext);
    return new TextDecoder().decode(decryptedData);
  } catch (error) {
    console.error("Decryption failed:", error);
    throw new Error("Failed to decrypt token."); 
  }
}

// --- Token Refresh Function ---
async function refreshAccessToken(userId: string, refreshToken: string): Promise<string> {
    console.log(`Gmail Proxy: Attempting to refresh access token for user ${userId}...`);
    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID!,
            client_secret: GOOGLE_CLIENT_SECRET!,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
        }),
    });

    const tokenData = await response.json();
    if (!response.ok) {
        console.error("Gmail Proxy Error: Google token refresh failed.", tokenData);
        // IMPORTANT: Handle cases where refresh token is invalid/revoked (e.g., error=invalid_grant)
        // Might need to delete the token record and force re-auth
        throw new Error(`Google token refresh failed: ${tokenData.error_description || tokenData.error || 'Unknown error'}`);
    }

    const newAccessToken = tokenData.access_token;
    const newExpiresIn = tokenData.expires_in;
    const newExpiresAt = new Date(Date.now() + newExpiresIn * 1000).toISOString();

    console.log(`Gmail Proxy: Token refreshed successfully for user ${userId}. Updating database...`);

    // Encrypt the new access token
    const encryptedNewAccessToken = await encryptToken(newAccessToken);

    // Update the database
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);
    const { error: dbUpdateError } = await supabaseAdmin
        .from('google_oauth_tokens')
        .update({ 
            encrypted_access_token: encryptedNewAccessToken, 
            expires_at: newExpiresAt,
            updated_at: new Date().toISOString()
         })
        .eq('user_id', userId);

    if (dbUpdateError) {
        console.error(`Gmail Proxy: Failed to update refreshed token in DB for user ${userId}:`, dbUpdateError);
        // Log error but proceed with the new token for this request
    }

    console.log(`Gmail Proxy: Database updated with refreshed token for user ${userId}.`);
    return newAccessToken; // Return the new plaintext token for immediate use
}

// --- Main Serve Function ---
serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  console.log("Gmail Proxy: Received request.");

  try {
    // 1. Get User from JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new Error('Missing or invalid Authorization header. User must be logged in.');
    }
    const jwt = authHeader.split(' ')[1];
    const supabaseClient = createClient(SUPABASE_URL!, Deno.env.get("SUPABASE_ANON_KEY")!); 
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(jwt);
    if (userError || !user) {
        const errorDetail = userError ? userError.message : 'User is null';
        console.error("Gmail Proxy Error: Invalid JWT or user not found.", errorDetail);
        return new Response(JSON.stringify({ error: `Unauthorized: ${errorDetail}` }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    console.log(`Gmail Proxy: Authenticated user ID: ${user.id}`);

    // 2. Retrieve and decrypt the user's Google token from the database
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);
    console.log(`Gmail Proxy: Fetching Google token record for user ${user.id}...`);
    const { data: tokenRecord, error: dbError } = await supabaseAdmin
      .from('google_oauth_tokens')
      .select('encrypted_access_token, encrypted_refresh_token, expires_at')
      .eq('user_id', user.id)
      .single();

    if (dbError) {
      if (dbError.code === 'PGRST116') { 
          console.log(`Gmail Proxy: No Google token record found for user ${user.id}.`);
          return new Response(JSON.stringify({ error: 'Google account not connected or token not found.' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      console.error(`Gmail Proxy: DB Error fetching token for user ${user.id}.`, dbError);
      throw new Error(`Database error fetching token: ${dbError.message}`);
    }

    if (!tokenRecord?.encrypted_access_token) {
        console.error(`Gmail Proxy: Token record found for user ${user.id}, but encrypted_access_token is missing.`);
        throw new Error('Stored access token is missing or invalid.');
    }

    console.log(`Gmail Proxy: Token record found for user ${user.id}. Checking expiry...`);
    let accessToken = "";
    const now = new Date();
    const expiresAt = new Date(tokenRecord.expires_at);

    if (now >= expiresAt) {
        console.warn(`Gmail Proxy: Access token for user ${user.id} has expired. Attempting refresh...`);
        if (!tokenRecord.encrypted_refresh_token) {
            console.error(`Gmail Proxy: Access token expired, but no refresh token found for user ${user.id}.`);
            throw new Error('Access token expired, and no refresh token available. Please reconnect Google account.');
        }
        const refreshToken = await decryptToken(tokenRecord.encrypted_refresh_token);
        accessToken = await refreshAccessToken(user.id, refreshToken);
    } else {
        console.log(`Gmail Proxy: Access token for user ${user.id} is valid. Decrypting...`);
        accessToken = await decryptToken(tokenRecord.encrypted_access_token);
        console.log(`Gmail Proxy: Access token decrypted for user ${user.id}.`);
    }
    
    if (!accessToken) {
        // This should theoretically not happen if decryption/refresh worked
        throw new Error('Failed to obtain a valid access token.');
    }

    // 3. Parse Request Body
    // Ensure body is read only once if needed elsewhere or handle potential errors
    let requestBody: GmailRequestBody;
    try {
        requestBody = await req.json();
    } catch (parseError) {
        console.error(`Gmail Proxy: Failed to parse request body for user ${user.id}. Error:`, parseError);
        return new Response(JSON.stringify({ error: 'Invalid request body. Expected JSON.' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const { action, payload } = requestBody;
    console.log(`Gmail Proxy: Action received: ${action} for user ${user.id}`);

    // 4. Construct Gmail API URL and Request Options
    let apiUrl = '';
    let fetchOptions: RequestInit = {
      method: 'GET', // Default method
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    };

    const userIdForGmail = 'me'; // Use 'me' to refer to the authenticated user

    try { // Wrap API construction in try-catch for payload errors
        switch (action) {
            case 'listMessages':
                // https://developers.google.com/gmail/api/reference/rest/v1/users.messages/list
                apiUrl = `https://gmail.googleapis.com/gmail/v1/users/${userIdForGmail}/messages`;
                if (payload) {
                const queryParams = new URLSearchParams(payload); // e.g., { maxResults: 10, q: 'label:inbox' }
                apiUrl += `?${queryParams.toString()}`;
                }
                break;
            case 'getMessage':
                // https://developers.google.com/gmail/api/reference/rest/v1/users.messages/get
                if (!payload?.messageId) {
                throw new Error("Missing 'messageId' in payload for getMessage action.");
                }
                apiUrl = `https://gmail.googleapis.com/gmail/v1/users/${userIdForGmail}/messages/${payload.messageId}`;
                 // Add format and fields query parameters if they exist in payload
                const messageParams = new URLSearchParams();
                if (payload.format) messageParams.set('format', payload.format);
                if (payload.fields) messageParams.set('fields', payload.fields);
                if (messageParams.toString()) apiUrl += `?${messageParams.toString()}`;
                break;
            case 'sendMessage':
                // https://developers.google.com/gmail/api/reference/rest/v1/users.messages/send
                // Requires raw RFC 822 formatted message, base64url encoded
                if (!payload?.raw) {
                    throw new Error("Missing 'raw' email content (base64url encoded) in payload for sendMessage action.");
                }
                apiUrl = `https://gmail.googleapis.com/gmail/v1/users/${userIdForGmail}/messages/send`;
                fetchOptions.method = 'POST';
                fetchOptions.body = JSON.stringify({ raw: payload.raw }); // Send raw in the body
                break;
             case 'markAsRead':
                 // https://developers.google.com/gmail/api/reference/rest/v1/users.messages/modify
                 if (!payload?.messageId) {
                     throw new Error("Missing 'messageId' in payload for markAsRead action.");
                 }
                 apiUrl = `https://gmail.googleapis.com/gmail/v1/users/${userIdForGmail}/messages/${payload.messageId}/modify`;
                 fetchOptions.method = 'POST';
                 // Ensure payload structure for modify is correct (addLabelIds, removeLabelIds)
                 fetchOptions.body = JSON.stringify({ removeLabelIds: ['UNREAD'], ...(payload.modifyBody || {}) }); // Allow passing other modifications
                 break;
             case 'getAttachment':
                 // https://developers.google.com/gmail/api/reference/rest/v1/users.messages.attachments/get
                 if (!payload?.messageId || !payload?.attachmentId) {
                     throw new Error("Missing 'messageId' or 'attachmentId' in payload for getAttachment action.");
                 }
                 apiUrl = `https://gmail.googleapis.com/gmail/v1/users/${userIdForGmail}/messages/${payload.messageId}/attachments/${payload.attachmentId}`;
                 // Response body is { size: integer, data: string (base64url) }
                 // No body needed for GET request
                 break;

            // Add cases for other Gmail actions as needed (e.g., drafts, labels, history)

            default:
                throw new Error(`Unsupported Gmail action: ${action}`);
        }
    } catch (payloadError) {
         console.error(`Gmail Proxy: Error processing payload for action '${action}', user ${user.id}:`, payloadError);
         return new Response(JSON.stringify({ error: `Invalid payload for action '${action}': ${payloadError.message}` }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    console.log(`Gmail Proxy: Calling Gmail API: ${fetchOptions.method} ${apiUrl}`);

    // 5. Call Gmail API
    const apiResponse = await fetch(apiUrl, fetchOptions);

    // 6. Handle API Response
    if (!apiResponse.ok) {
      const errorBodyText = await apiResponse.text(); // Read body as text first
      let errorJson = { error: { message: `Gmail API Error: ${apiResponse.status} ${apiResponse.statusText}`, details: errorBodyText } }; // Default structure
      try {
          const parsedJson = JSON.parse(errorBodyText); // Try parsing as JSON
          // Use parsed JSON if valid, otherwise keep the default structure
          if (parsedJson && typeof parsedJson === 'object') {
              errorJson = parsedJson;
          }
      } catch (e) {
           console.warn("Gmail API error response was not valid JSON:", errorBodyText);
      }
      console.error(`Gmail Proxy: Gmail API call failed for user ${user.id}. Status: ${apiResponse.status}. Action: ${action}. Body:`, JSON.stringify(errorJson));

      // Check for 401/403 specifically, could indicate token issue despite refresh logic
       if (apiResponse.status === 401 || apiResponse.status === 403) {
           console.warn(`Gmail Proxy: Received ${apiResponse.status} from Gmail API for user ${user.id}. Token might be invalid/revoked despite checks/refresh attempts.`);
           // Consider deleting the token record here to force re-auth if this happens frequently
           // await supabaseAdmin.from('google_oauth_tokens').delete().eq('user_id', user.id);
       }

      // Forward the error structure Gmail sends (or our default one)
       return new Response(JSON.stringify(errorJson), {
        status: apiResponse.status, // Forward the status from Gmail
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Handle potential non-JSON responses (like attachments)
    const contentType = apiResponse.headers.get("content-type");
    let responseData: any;
    if (contentType && contentType.includes("application/json")) {
        responseData = await apiResponse.json();
    } else {
        // For non-JSON (like attachments), potentially return blob or text
        // For now, let's assume JSON or handle specific cases like attachments if needed
        responseData = await apiResponse.text(); // Or handle as blob/arrayBuffer if required
        // If action was getAttachment, responseData is already the JSON { size, data }
         if (action === 'getAttachment') {
             try {
                responseData = JSON.parse(responseData);
             } catch (e) {
                 console.error(`Gmail Proxy: Failed to parse JSON for getAttachment response for user ${user.id}. Body:`, responseData);
                 // Fallback or throw error
             }
         } else {
            console.warn(`Gmail Proxy: Received non-JSON response for action ${action}. Content-Type: ${contentType}`);
         }
    }

    console.log(`Gmail Proxy: Gmail API call successful for user ${user.id}. Action: ${action}.`);

    // 7. Return Response to Client
    return new Response(JSON.stringify(responseData), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    });

  } catch (error) {
    console.error("Gmail Proxy Function General Error:", error);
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

  curl -i --location --request POST 'http://127.0.0.1:0/functions/v1/gmail-proxy' \
    --header 'Authorization: Bearer ' \
    --header 'Content-Type: application/json' \
    --data '{"name":"Functions"}'

*/
