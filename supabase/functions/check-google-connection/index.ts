import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Environment variables
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY"); // Needed for getUser
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"); // Needed for admin query

// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*', // Allow requests from any origin
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // 1. Get User from JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new Error('Missing or invalid Authorization header');
    }
    const jwt = authHeader.split(' ')[1];

    const supabaseClient = createClient(SUPABASE_URL!, SUPABASE_ANON_KEY!);
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      console.error("Check Connection Error: Invalid JWT or user not found", userError);
      return new Response(JSON.stringify({ error: 'Unauthorized: Invalid JWT or user not found' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 2. Check google_oauth_tokens table using Admin Client
    const supabaseAdmin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!);
    const { data, error: dbError } = await supabaseAdmin
      .from('google_oauth_tokens') // Query the correct table
      .select('user_id') // Select minimal data
      .eq('user_id', user.id) // Filter by the logged-in user's ID
      .maybeSingle(); // Use maybeSingle to handle 0 or 1 result without error

    if (dbError) {
      console.error("Check Connection DB Error:", dbError);
      throw new Error('Database error checking connection status.');
    }

    const isConnected = !!data; // True if a record was found, false otherwise

    // 3. Return connection status
    return new Response(JSON.stringify({ isConnected: isConnected }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error("Check Connection Function Error:", error);
    return new Response(JSON.stringify({ error: error.message || 'Internal Server Error' }), {
      status: error.message.includes('Unauthorized') ? 401 : 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}); 