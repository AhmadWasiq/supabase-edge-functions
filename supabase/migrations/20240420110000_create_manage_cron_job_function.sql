-- Function to safely schedule or unschedule pg_cron jobs
-- Uses SECURITY DEFINER to run with elevated privileges needed for cron schema
CREATE OR REPLACE FUNCTION public.manage_pg_cron_job(
    p_job_name text,
    p_schedule text,
    p_sql_command text,
    p_enable boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER -- Important: Run as the function owner (usually postgres)
-- Set search_path to ensure extensions are found correctly
SET search_path = extensions, public
AS $$
DECLARE
    job_exists boolean;
BEGIN
    -- Check if the job already exists
    SELECT EXISTS (
        SELECT 1
        FROM cron.job
        WHERE jobname = p_job_name
    ) INTO job_exists;

    IF p_enable THEN
        -- Schedule the job
        -- If it already exists, unschedule first to update it (or use cron.alter_job if available/preferred)
        IF job_exists THEN
            RAISE NOTICE 'Cron job % already exists, unscheduling first to update.', p_job_name;
            PERFORM cron.unschedule(p_job_name);
        END IF;
        
        RAISE NOTICE 'Scheduling cron job: %, Schedule: %, Command: %s', p_job_name, p_schedule, p_sql_command;
        PERFORM cron.schedule(p_job_name, p_schedule, p_sql_command);
        
    ELSE
        -- Unschedule the job only if it exists
        IF job_exists THEN
            RAISE NOTICE 'Unscheduling cron job: %', p_job_name;
            PERFORM cron.unschedule(p_job_name);
        ELSE
            RAISE NOTICE 'Cron job % does not exist, no need to unschedule.', p_job_name;
        END IF;
    END IF;

    RETURN true;
EXCEPTION
    WHEN others THEN
        RAISE WARNING 'Error managing cron job %: %', p_job_name, SQLERRM;
        RETURN false;
END;
$$;

-- Grant execute permission to the authenticated role (and potentially service_role if needed)
-- Adjust role as necessary. Authenticated users call the edge function, which uses service_role key.
-- Granting to service_role allows the function when called with service key to execute this.
GRANT EXECUTE ON FUNCTION public.manage_pg_cron_job(text, text, text, boolean) TO service_role;
-- Optionally grant to authenticated if you ever plan to call it directly from client-side (less common for cron management)
-- GRANT EXECUTE ON FUNCTION public.manage_pg_cron_job(text, text, text, boolean) TO authenticated; 