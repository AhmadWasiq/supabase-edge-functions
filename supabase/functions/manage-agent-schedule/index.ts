import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Environment variables (set as Supabase Secrets)
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const CRON_FUNCTION_URL = Deno.env.get("CRON_FUNCTION_URL"); // e.g., https://<project_ref>.supabase.co/functions/v1/email-responder-cron
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY"); // Needed for invoking function in pg_cron

// CORS headers for all responses
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('', { headers: corsHeaders });
  }

  // Ensure this is a POST request
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { 
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  // 1. Get parameters from request body
  let agentConfigId: string | undefined;
  let enable: boolean | undefined;
  try {
    const body = await req.json();
    agentConfigId = body.agent_config_id;
    enable = body.enable;

    if (typeof agentConfigId !== 'string' || typeof enable !== 'boolean') {
      throw new Error('Missing or invalid parameters: agent_config_id (string) and enable (boolean) are required.');
    }
  } catch (error) {
    console.error("Error parsing request body:", error);
    return new Response(`Bad Request: ${error.message}`, { 
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
  
  console.log(`Request received to ${enable ? 'enable' : 'disable'} agent config: ${agentConfigId}`);

  // 2. Validate environment variables
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !CRON_FUNCTION_URL || !SUPABASE_ANON_KEY) {
    console.error('Missing required environment variables for manage-agent-schedule function.');
    return new Response('Server configuration error', { 
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  // 3. Create Supabase Admin Client
  const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // Define the unique cron job name based on the config ID
  const cronJobName = `email-responder-${agentConfigId}`;

  try {
    // Fetch the agent configuration including schedule_interval
    console.log(`Fetching agent configuration for ID: ${agentConfigId}`);
    const { data: agentConfig, error: configError } = await supabaseAdmin
      .from('agent_configurations')
      .select('schedule_interval, is_enabled')
      .eq('id', agentConfigId)
      .single();
    
    if (configError) {
      console.error('Error fetching agent configuration:', configError);
      return new Response('Failed to fetch agent configuration', { 
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
    
    // Use the custom schedule interval or fallback to default
    const scheduleInterval = agentConfig.schedule_interval || '*/10 * * * *';
    console.log(`Using schedule interval: ${scheduleInterval}`);
  
    // 4. Update the agent's enabled status in the database
    console.log(`Updating agent_configurations table for ID: ${agentConfigId}, set is_enabled=${enable}`);
    const { error: updateError } = await supabaseAdmin
      .from('agent_configurations')
      .update({ is_enabled: enable, updated_at: new Date().toISOString() })
      .eq('id', agentConfigId);

    if (updateError) {
      console.error('Error updating agent configuration status:', updateError);
      // Check if it was a RowLevelSecurity violation (e.g., user doesn't own the config)
      if (updateError.code === '42501') { // RLS violation
        return new Response('Forbidden: You do not own this agent configuration', { 
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
      if (updateError.code === '23503') { // Foreign key violation (less likely here)
        return new Response('Invalid agent configuration ID', { 
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
      return new Response('Failed to update agent status', { 
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
    console.log('Agent status updated successfully in database.');

    // 5. Prepare parameters for the RPC call
    const functionBody = JSON.stringify({ agent_config_id: agentConfigId });
    const sqlCommandToSchedule = `
      SELECT net.http_post(
        url:='${CRON_FUNCTION_URL}',
        headers:='{"Content-Type": "application/json", "Authorization": "Bearer ${SUPABASE_ANON_KEY}"}'::jsonb,
        body:='${functionBody}'::jsonb
      );
    `; // Note: No longer need quote_literal here as the whole command goes into the RPC parameter

    // 6. Call the RPC function to schedule or unschedule the job
    console.log(`${enable ? 'Scheduling' : 'Unscheduling'} pg_cron job: ${cronJobName} via RPC.`);
    const { data: rpcSuccess, error: rpcError } = await supabaseAdmin.rpc('manage_pg_cron_job', {
        p_job_name: cronJobName,
        p_schedule: scheduleInterval,
        p_sql_command: sqlCommandToSchedule, 
        p_enable: enable
    });

    if (rpcError || !rpcSuccess) {
        console.error('Error managing pg_cron schedule via RPC:', rpcError);
        // Attempt to revert the is_enabled status? Or log for manual intervention.
        console.error('Database status might be inconsistent with cron schedule!');
        // Try reverting DB status for consistency
        await supabaseAdmin
            .from('agent_configurations')
            .update({ is_enabled: !enable, updated_at: new Date().toISOString() })
            .eq('id', agentConfigId);
            
        return new Response(`Failed to update cron schedule: ${rpcError?.message || 'RPC returned false'}`, { 
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
    }
    
    console.log(`pg_cron job ${enable ? 'scheduled' : 'unscheduled'} successfully via RPC.`);

    // 7. Return Success
    return new Response(JSON.stringify({ 
        message: `Agent ${agentConfigId} successfully ${enable ? 'enabled' : 'disabled'}.` 
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200
    });

  } catch (error) {
    console.error('Error in manage-agent-schedule function:', error);
    return new Response(`Internal Server Error: ${error.message}`, { 
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
})

/*
TODO:
- Set required environment variables (SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL, CRON_FUNCTION_URL, SUPABASE_ANON_KEY) as Supabase secrets.
*/ 