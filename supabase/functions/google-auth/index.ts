import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsHeaders } from "../_shared/cors.js";

interface RequestBody {
  action: 'auth-url' | 'token-exchange' | 'refresh-token' | 'send-email';
  code?: string;
  refreshToken?: string;
  email?: {
    to: string;
    subject: string;
    body: string;
    html?: boolean;
  };
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  
  try {
    const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID');
    const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET');
    const GMAIL_USER = Deno.env.get('GMAIL_USER');
    
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      throw new Error('Missing Google API credentials');
    }

    const requestData = await req.json();
    const { action, ...body } = requestData as RequestBody;
    
    // Get the base URL from the request for OAuth redirects
    const requestUrl = new URL(req.url);
    const baseUrl = `${requestUrl.protocol}//${requestUrl.host}`;
    
    console.log(`Processing Google Auth action: ${action}`);
    
    if (action === 'auth-url') {
      // Generate OAuth URL for Google authentication
      const redirectUri = `${baseUrl}/auth/callback`;
      const scope = 'email profile https://www.googleapis.com/auth/gmail.send';
      
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scope)}&access_type=offline&prompt=consent`;
      
      return new Response(JSON.stringify({ url: authUrl }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    else if (action === 'token-exchange' && body.code) {
      // Exchange auth code for tokens
      const redirectUri = `${baseUrl}/auth/callback`;
      
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          code: body.code,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      
      const data = await response.json();
      
      // Store the refresh token in the database for later use
      // This would typically involve a Supabase client, similar to your check-google-connection function
      
      return new Response(JSON.stringify(data), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    else if (action === 'refresh-token' && body.refreshToken) {
      // Refresh access token
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          refresh_token: body.refreshToken,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          grant_type: 'refresh_token',
        }),
      });
      
      const data = await response.json();
      
      return new Response(JSON.stringify(data), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    else if (action === 'send-email' && body.email) {
      // This would require an access token, which could be obtained using the refresh token
      // For simplicity, this example doesn't include the full Gmail API integration
      
      return new Response(JSON.stringify({ 
        success: false,
        message: 'Email sending requires additional implementation with Gmail API' 
      }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 501, // Not Implemented
      });
    }
    
    else {
      throw new Error('Invalid action or missing required parameters');
    }
  } catch (error) {
    console.error("Google Auth Function Error:", error);
    return new Response(JSON.stringify({ error: error.message || 'Internal Server Error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}); 