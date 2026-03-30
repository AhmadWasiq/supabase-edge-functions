import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// Interfaces (consider sharing these from a common types location if possible)
interface EmailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

interface EmailMessage {
  id: string;
  threadId: string;
  snippet: string;
  subject?: string;
  from?: string;
  to?: string;
  cc?: string;
  date?: string;
  bodyHtml?: string;
  bodyText?: string;
  attachments?: EmailAttachment[];
  messageIdHeader?: string;
  referencesHeader?: string;
}

interface EmailData {
  to: string | string[];
  subject: string;
  body?: string;
  html?: string;
  // Attachments might be complex to handle in edge functions, simplify for now
}

interface EmailResponderConfig {
  user_id: string; // Need user ID to fetch credentials
  systemPrompt: string;
}

// --- Environment Variables (Set in Supabase Secrets) ---
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
const GMAIL_CLIENT_ID = Deno.env.get("GMAIL_CLIENT_ID");
const GMAIL_CLIENT_SECRET = Deno.env.get("GMAIL_CLIENT_SECRET");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"); 
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const GMAIL_USER_EMAIL = Deno.env.get("GMAIL_USER_EMAIL"); // Added for filtering

// CORS headers for all responses
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

// --- Gmail API Logic (Adapted) ---
// Function to refresh Google Access Token
async function refreshGoogleToken(refreshToken: string): Promise<string | null> {
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET) {
    console.error('Gmail client credentials missing in environment variables.');
    return null;
  }
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: GMAIL_CLIENT_ID,
        client_secret: GMAIL_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!response.ok) {
      const errorData = await response.json();
      console.error('Failed to refresh Google token:', response.status, errorData);
      return null;
    }
    const tokens = await response.json();
    return tokens.access_token;
  } catch (error) {
    console.error('Error refreshing Google token:', error);
    return null;
  }
}

// Function to fetch unread emails (Implemented)
async function getUnreadGmailEmails(accessToken: string, maxResults: number = 5): Promise<EmailMessage[]> {
  console.log("Fetching unread emails...");
  try {
    const listResponse = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is:unread&maxResults=${maxResults}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (!listResponse.ok) {
      throw new Error(`Failed to list unread emails: ${listResponse.status} ${listResponse.statusText}`);
    }

    const listResult = await listResponse.json();
    if (!listResult.messages || listResult.messages.length === 0) {
      return [];
    }

    const emailPromises = listResult.messages.map(async (msg: { id: string, threadId: string }) => {
      try {
        const detailResponse = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );

        if (!detailResponse.ok) {
          console.error(`Failed to fetch email details for ${msg.id}: ${detailResponse.status}`);
          return null; 
        }

        const emailDetail = await detailResponse.json();
        const headers = emailDetail.payload?.headers || [];
        const subject = headers.find((h: any) => h.name.toLowerCase() === 'subject')?.value || '';
        const from = headers.find((h: any) => h.name.toLowerCase() === 'from')?.value || '';
        const to = headers.find((h: any) => h.name.toLowerCase() === 'to')?.value || '';
        const cc = headers.find((h: any) => h.name.toLowerCase() === 'cc')?.value || '';
        const date = headers.find((h: any) => h.name.toLowerCase() === 'date')?.value || '';
        const messageIdHeader = headers.find((h: any) => h.name.toLowerCase() === 'message-id')?.value || '';
        const referencesHeader = headers.find((h: any) => h.name.toLowerCase() === 'references')?.value || '';

        let bodyHtml = '';
        let bodyText = '';
        // Simplified attachment handling for now - just noting existence if needed later
        // const attachments: EmailAttachment[] = []; 

        const processParts = (parts: any[]) => {
          if (!parts) return;
          parts.forEach((part: any) => {
            if (part.mimeType === 'text/html' && part.body?.data) {
              bodyHtml = new TextDecoder().decode(Uint8Array.from(atob(part.body.data.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
            } else if (part.mimeType === 'text/plain' && part.body?.data) {
              bodyText = new TextDecoder().decode(Uint8Array.from(atob(part.body.data.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
            }
            // TODO: Add attachment parsing if needed
            if (part.parts) {
              processParts(part.parts);
            }
          });
        };

        if (emailDetail.payload) {
            if (emailDetail.payload.mimeType?.includes('multipart/') && emailDetail.payload.parts) {
              processParts(emailDetail.payload.parts);
            } else if (emailDetail.payload.body?.data) {
               const bodyData = emailDetail.payload.body.data.replace(/-/g, '+').replace(/_/g, '/');
               const decodedBody = new TextDecoder().decode(Uint8Array.from(atob(bodyData), c => c.charCodeAt(0)));
               if (emailDetail.payload.mimeType === 'text/html') {
                 bodyHtml = decodedBody;
               } else {
                 bodyText = decodedBody;
               }
            }
        }

        return {
          id: msg.id,
          threadId: msg.threadId,
          snippet: emailDetail.snippet || '',
          subject,
          from,
          to,
          cc,
          date,
          bodyHtml,
          bodyText,
          // attachments, // Add back if implemented
          messageIdHeader,
          referencesHeader,
        };
      } catch (error) {
        console.error(`Error processing email ${msg.id}:`, error);
        return null;
      }
    });

    const emailDetails = await Promise.all(emailPromises);
    return emailDetails.filter(email => email !== null) as EmailMessage[];

  } catch (error) {
    console.error('Error fetching unread emails:', error);
    return []; 
  }
}

// Helper to convert string to Base64URL
function base64UrlEncode(str: string): string {
    const base64 = btoa(unescape(encodeURIComponent(str)));
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Function to send a reply (Implemented)
async function sendGmailReply(accessToken: string, threadId: string, originalMessage: EmailMessage, replyData: EmailData): Promise<boolean> {
   console.log(`Sending reply for thread ${threadId} to ${replyData.to}`);
   try {
      const from = Deno.env.get("GMAIL_USER_EMAIL"); // Use a configured sender email if needed, or rely on API default
      if (!from) console.warn("GMAIL_USER_EMAIL not set, Gmail API will use authenticated user.");

      const to = Array.isArray(replyData.to) ? replyData.to.join(',') : replyData.to;
      const subject = replyData.subject || `Re: ${originalMessage.subject || ''}`;
      const body = replyData.body || '';
      // Simple HTML conversion (replace newlines with <br>)
      const htmlBody = replyData.html || body.replace(/\n/g, '<br>');

      const originalMessageIdHeader = originalMessage.messageIdHeader ? 
        (originalMessage.messageIdHeader.startsWith('<') ? originalMessage.messageIdHeader : `<${originalMessage.messageIdHeader}>`) 
        : '';
      
      let references = originalMessage.referencesHeader || '';
      if (originalMessageIdHeader) {
          references = references ? `${references} ${originalMessageIdHeader}` : originalMessageIdHeader;
      }
      
      const boundary = `boundary_--${Math.random().toString(36).substring(2)}`;
      
      let emailContent = from ? `From: ${from}\r\n` : ''; // Gmail API sets From if not provided
      emailContent += `To: ${to}\r\n`;
      // Simple CC handling (assuming replyData.to contains all recipients if array)
      // TODO: Add proper CC handling if needed
      emailContent += `Subject: ${subject}\r\n`;
      if (originalMessageIdHeader) emailContent += `In-Reply-To: ${originalMessageIdHeader}\r\n`;
      if (references) emailContent += `References: ${references}\r\n`;
      emailContent += 'MIME-Version: 1.0\r\n';
      emailContent += `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n`;
      
      // Text version
      emailContent += `--${boundary}\r\n`;
      emailContent += 'Content-Type: text/plain; charset="UTF-8"\r\n\r\n';
      emailContent += body;
      emailContent += '\r\n\r\n';
      
      // HTML version
      emailContent += `--${boundary}\r\n`;
      emailContent += 'Content-Type: text/html; charset="UTF-8"\r\n\r\n';
      emailContent += htmlBody;
      emailContent += '\r\n\r\n';
      
      emailContent += `--${boundary}--`;
      
      const encodedEmail = base64UrlEncode(emailContent);
      
      const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          raw: encodedEmail,
          threadId: threadId 
        }),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        console.error(`Failed to send reply: ${response.status} ${response.statusText} - ${errorBody}`);
        return false;
      }
      console.log('Reply sent successfully.');
      return true;
   } catch (error) {
     console.error('Error sending reply:', error);
     return false;
   }
}

// Function to mark email as read (Implemented)
async function markGmailAsRead(accessToken: string, messageId: string): Promise<boolean> {
   console.log(`Marking ${messageId} as read.`);
   try {
       const response = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/modify`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            removeLabelIds: ['UNREAD']
          }),
        }
      );
      if (!response.ok) {
        const errorBody = await response.text();
        console.error(`Failed to mark message as read: ${response.status} ${response.statusText} - ${errorBody}`);
        return false;
      }
      console.log(`Message ${messageId} marked as read.`);
      return true;
   } catch (error) {
     console.error(`Error marking message ${messageId} as read:`, error);
     return false;
   }
}

// --- OpenAI API Logic (Adapted) ---
async function generateOpenAIReply(prompt: string): Promise<string | null> {
  if (!OPENAI_API_KEY) {
    console.error('OpenAI API key missing.');
    return null;
  }
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini", // Or your preferred model
        messages: [{ role: "user", content: prompt }],
        max_tokens: 150,
        temperature: 0.7,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      console.error('OpenAI API error:', response.status, errorData);
      return null;
    }

    const data = await response.json();
    return data.choices?.[0]?.message?.content?.trim() || null;

  } catch (error) {
     console.error('Error calling OpenAI:', error);
     return null;
  }
}

// --- Main Edge Function Logic ---
serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('', { headers: corsHeaders });
  }

  // 1. Check if invoked correctly
  console.log('Email Responder Cron Function Invoked');
  const requestBody = await req.json().catch(() => ({})); 
  // Expect agent_config_id to be passed, which relates to a user and the specific agent instance
  const agentConfigId = requestBody.agent_config_id; 

  if (!agentConfigId) {
      console.error('Missing agent_config_id in request body.');
      return new Response('Missing agent_config_id parameter', { status: 400 });
  }

  // 2. Create Supabase client with Service Role Key
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Supabase URL or Service Role Key missing.');
    return new Response('Server configuration error', { status: 500 });
  }
  const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  try {
    // 3. Fetch Agent Config (which includes user_id and system_prompt)
    console.log(`Fetching config for agent_config_id: ${agentConfigId}`);
    const { data: agentConfigData, error: agentConfigError } = await supabaseAdmin
      .from('agent_configurations')
      .select('user_id, system_prompt, is_enabled') // Fetch user_id and prompt
      .eq('id', agentConfigId)
      .eq('agent_type', 'email-responder') // Ensure it's the correct agent type
      .single();

    if (agentConfigError) {
      console.error('Error fetching agent configuration:', agentConfigError);
      return new Response('Failed to fetch agent configuration', { status: 500 });
    }

    if (!agentConfigData) {
        console.error(`Agent configuration not found for ID: ${agentConfigId}`);
        return new Response('Agent configuration not found', { status: 404 });
    }
    
    if (!agentConfigData.is_enabled) {
        console.log(`Agent ${agentConfigId} is disabled. Skipping execution.`);
        return new Response(JSON.stringify({ message: 'Agent disabled' }), { headers: { 'Content-Type': 'application/json' } });
    }

    const userId = agentConfigData.user_id;
    const systemPrompt = agentConfigData.system_prompt;

    if (!userId || !systemPrompt) {
      console.error(`User ID or system prompt missing in agent config ${agentConfigId}`);
      return new Response('Incomplete agent configuration', { status: 400 });
    }

    // 4. Fetch User's Refresh Token Secret ID from Supabase DB
    console.log(`Fetching Google token secret ID for user: ${userId}`);
    const { data: tokenData, error: tokenError } = await supabaseAdmin
      .from('user_oauth_tokens')
      .select('refresh_token_secret_id')
      .eq('user_id', userId)
      .eq('provider', 'google') // Match the provider
      .single();

    if (tokenError) {
      console.error('Error fetching user token secret ID:', tokenError);
      return new Response('Failed to fetch user token', { status: 500 });
    }

    if (!tokenData || !tokenData.refresh_token_secret_id) {
      console.error(`Google refresh token secret ID not found for user ${userId}`);
      // Consider updating agent status to 'error' or 'needs_reauth'
      return new Response('User Google token not found', { status: 404 });
    }

    const refreshTokenSecretId = tokenData.refresh_token_secret_id;

    // 5. Decrypt Refresh Token using Vault
    console.log(`Decrypting refresh token secret ID: ${refreshTokenSecretId}`);
    let refreshToken: string | null = null;
    try {
        // Ensure you have granted necessary permissions for the vault.decrypted_secrets view
        // to the postgres role or the role edge functions run as.
        const { data: secretData, error: secretError } = await supabaseAdmin
            .from('decrypted_secrets') // Use the vault view
            .select('decrypted_secret')
            .eq('id', refreshTokenSecretId)
            .single();

        if (secretError) {
            console.error('Error accessing decrypted_secrets view:', secretError);
            throw new Error(`Vault decryption error: ${secretError.message}`);
        }
        if (!secretData || !secretData.decrypted_secret) {
            console.error('Decrypted secret not found or is null for ID:', refreshTokenSecretId);
            throw new Error('Decrypted secret not found in vault');
        }
        refreshToken = secretData.decrypted_secret;
        console.log(`Successfully decrypted refresh token for user ${userId}`);
    } catch (decryptionError) {
        console.error('Vault decryption failed:', decryptionError);
        return new Response('Failed to decrypt token', { status: 500 });
    }
    
    if (!refreshToken) {
        // This case should ideally be caught by the try/catch, but as a safeguard:
        console.error('Refresh token is null after decryption attempt.');
        return new Response('Token decryption resulted in null', { status: 500 });
    }

    // 6. Refresh Google Access Token
    const accessToken = await refreshGoogleToken(refreshToken);
    if (!accessToken) {
      console.error('Failed to get valid Google access token using refresh token.');
      return new Response('Gmail authentication failed (refresh)', { status: 500 });
    }
    console.log('Successfully refreshed Google access token.');

    // 7. Get Unread Emails
    const unreadEmails = await getUnreadGmailEmails(accessToken, 5);
    console.log(`Found ${unreadEmails.length} unread emails.`);
    if (unreadEmails.length === 0) {
        return new Response(JSON.stringify({ message: 'No unread emails' }), { headers: { 'Content-Type': 'application/json' } });
    }

    // 8. Process Emails
    let emailsProcessed = 0;
    for (const email of unreadEmails) {
        const fromAddress = email.from?.match(/<(.*)>/)?.[1] || email.from || '';
        // Skip noreply addresses AND emails sent from the agent's own address
        if (fromAddress.includes('noreply') || (GMAIL_USER_EMAIL && fromAddress.toLowerCase() === GMAIL_USER_EMAIL.toLowerCase())) {
            console.log(`Skipping email from ${email.from} (noreply or self-sent).`);
            // Mark as read to avoid re-processing
            await markGmailAsRead(accessToken, email.id); 
            continue;
        }
        console.log(`Processing email: ${email.subject} from ${email.from}`);

        // 9. Generate AI Response Prompt
        const emailContent = `Subject: ${email.subject || ''}\nFrom: ${email.from || ''}\nDate: ${email.date || ''}\nBody:\n${email.bodyText || email.snippet}`;
        // Use the fetched systemPrompt
        const prompt = `${systemPrompt}\n\n--- Start of Incoming Email ---\n${emailContent}\n--- End of Incoming Email ---\n\nBased on the system prompt and the email above, generate a suitable reply body only.`;

        // 10. Get AI Reply
        const aiReplyBody = await generateOpenAIReply(prompt);
        if (!aiReplyBody) {
            console.warn(`AI generated no reply for ${email.id}. Skipping.`);
            continue;
        }
        console.log(`AI Generated Reply Body for ${email.id}:`, aiReplyBody);

        // 11. Send Reply via Gmail
        const replyData: EmailData = {
            to: email.from || '',
            subject: `Re: ${email.subject || ''}`,
            body: aiReplyBody,
        };
        
        // TODO: Implement actual sendGmailReply call
        const replySent = await sendGmailReply(accessToken, email.threadId, email, replyData);

        // 12. Mark as Read if Sent Successfully
        if (replySent) {
            console.log(`Reply sent for ${email.id}, marking as read.`);
            // TODO: Implement actual markGmailAsRead call
            await markGmailAsRead(accessToken, email.id);
            emailsProcessed++;
        } else {
             console.error(`Failed to send reply for ${email.id}.`);
        }
        await new Promise(resolve => setTimeout(resolve, 500)); // Small delay
    }

    return new Response(JSON.stringify({ message: `Processed ${emailsProcessed} emails.` }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200
    });

  } catch (error) {
    console.error('Error in Email Responder Edge Function:', error);
    return new Response(`Internal Server Error: ${error.message}`, { 
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
})

/* 
Remaining TODOs:
- Handle token storage during Google OAuth flow.
- Set up pg_cron schedule dynamically (likely needs another function).
- Create Supabase function/endpoint for frontend to enable/disable pg_cron schedule.
- Update frontend toggleAutomation to call the management function.
- Refine error handling and logging (especially around Vault permissions).
- Implement better email filtering logic.
*/ 