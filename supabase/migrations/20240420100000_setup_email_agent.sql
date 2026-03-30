-- Enable necessary extensions
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA extensions;
-- Vault is already installed per previous check, ensure pgsodium is for vault's use
CREATE EXTENSION IF NOT EXISTS pgsodium WITH SCHEMA extensions; 

-- Table to store agent configurations per user
CREATE TABLE public.agent_configurations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    agent_type text NOT NULL, -- e.g., 'email-responder'
    system_prompt text,
    is_enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Add indexes
CREATE INDEX idx_agent_configurations_user_id ON public.agent_configurations(user_id);
CREATE INDEX idx_agent_configurations_agent_type ON public.agent_configurations(agent_type);

-- Enable RLS
ALTER TABLE public.agent_configurations ENABLE ROW LEVEL SECURITY;

-- Allow users to manage their own configurations
CREATE POLICY "Allow users to manage their own agent configurations"
ON public.agent_configurations
FOR ALL
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

-- Table to store OAuth tokens securely using Vault
-- Assumption: Refresh tokens will be stored in vault.secrets, and this table links the user to the secret ID.
CREATE TABLE public.user_oauth_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    provider text NOT NULL, -- e.g., 'google'
    refresh_token_secret_id uuid REFERENCES vault.secrets(id) ON DELETE SET NULL, -- Link to the secret in the vault
    -- Add columns for access token, expiry etc. if needed, potentially also stored in vault
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- Ensure a user has only one set of tokens per provider
    UNIQUE (user_id, provider) 
);

-- Add indexes
CREATE INDEX idx_user_oauth_tokens_user_id ON public.user_oauth_tokens(user_id);
CREATE INDEX idx_user_oauth_tokens_provider ON public.user_oauth_tokens(provider);

-- Enable RLS
ALTER TABLE public.user_oauth_tokens ENABLE ROW LEVEL SECURITY;

-- Allow users to manage their own tokens
-- Note: Inserting/Updating requires handling the vault.secrets interaction separately (e.g., in a security definer function)
-- This policy allows select/delete by the user. Direct insert/update might be restricted depending on vault setup.
CREATE POLICY "Allow users to view/delete their own oauth tokens"
ON public.user_oauth_tokens
FOR SELECT, DELETE
USING (auth.uid() = user_id);

-- Optional: Trigger to update 'updated_at' timestamp
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER update_agent_configurations_updated_at
BEFORE UPDATE ON public.agent_configurations
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_user_oauth_tokens_updated_at
BEFORE UPDATE ON public.user_oauth_tokens
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column(); 