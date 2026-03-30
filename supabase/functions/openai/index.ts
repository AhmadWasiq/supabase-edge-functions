import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsHeaders } from "../_shared/cors.js";

interface RequestBody {
  model?: string;
  prompt?: string;
  messages?: Array<{role: string, content: string}>;
  max_tokens?: number;
  temperature?: number;
  endpoint?: string;
  stream?: boolean;
  language?: string;
  response_format?: string;
  transcription_request?: {
    model: string;
    language?: string;
    response_format?: string;
    temperature?: number;
    prompt?: string;
  };
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  
  try {
    const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY');
    if (!OPENAI_API_KEY) {
      throw new Error('Missing OpenAI API key');
    }

    // Check content type to determine how to process the request
    const contentType = req.headers.get('content-type') || '';

    // Handle multipart form data (audio file uploads)
    if (contentType.includes('multipart/form-data')) {
      console.log("Processing multipart form data for audio transcription");
      const formData = await req.formData();
      
      // Create a new form to send to OpenAI
      const openAIFormData = new FormData();
      
      // Get the audio file
      const file = formData.get('file');
      if (!file || !(file instanceof File)) {
        throw new Error('No audio file provided or invalid file');
      }
      
      // Add the file to the OpenAI form
      openAIFormData.append('file', file);
      
      // Add other parameters
      const model = formData.get('model')?.toString() || 'gpt-4o-transcribe';
      openAIFormData.append('model', model);
      
      // Optional parameters
      if (formData.has('language')) {
        openAIFormData.append('language', formData.get('language')!.toString());
      }
      
      if (formData.has('prompt')) {
        openAIFormData.append('prompt', formData.get('prompt')!.toString());
      }
      
      if (formData.has('response_format')) {
        openAIFormData.append('response_format', formData.get('response_format')!.toString());
      } else {
        openAIFormData.append('response_format', 'json');
      }
      
      if (formData.has('temperature')) {
        openAIFormData.append('temperature', formData.get('temperature')!.toString());
      }
      
      console.log(`Making OpenAI transcription request with model ${model}`);
      
      // Make request to OpenAI
      const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENAI_API_KEY}`,
          // No content-type header for multipart/form-data, browser will set it with boundary
        },
        body: openAIFormData,
      });
      
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`OpenAI API error: ${response.status} ${errorText}`);
      }
      
      const data = await response.json();
      
      return new Response(JSON.stringify(data), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: response.status,
      });
    }
    
    // Handle JSON requests (regular API calls and streaming transcriptions)
    const requestData = await req.json();
    const { endpoint = 'chat/completions', stream = false, ...body } = requestData as RequestBody;

    // Handle the special case for audio transcriptions without a file (metadata only)
    if (endpoint === 'audio/transcriptions' && body.transcription_request) {
      console.log("Received audio transcription request without file");
      return new Response(JSON.stringify({ 
        error: "For audio transcription, please use multipart/form-data to include the audio file" 
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Default model if not provided
    const model = body.model || 'gpt-3.5-turbo';
    
    // Build request payload based on endpoint
    let payload: any = {};
    
    if (endpoint === 'chat/completions') {
      payload = {
        model,
        messages: body.messages || [{ role: "user", content: body.prompt || "" }],
        max_tokens: body.max_tokens || 1000,
        temperature: body.temperature || 0.7,
        stream: stream,
      };
    } else if (endpoint === 'completions') {
      payload = {
        model,
        prompt: body.prompt || "",
        max_tokens: body.max_tokens || 1000,
        temperature: body.temperature || 0.7,
        stream: stream,
      };
    } else {
      // For other endpoints, just pass through all parameters
      payload = {
        model,
        ...body,
        stream: stream,
      };
    }

    console.log(`Making OpenAI request to ${endpoint} with model ${model}${stream ? ' (streaming)' : ''}`);
    
    // Make request to OpenAI
    const response = await fetch(`https://api.openai.com/v1/${endpoint}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    // Handle streaming responses
    if (stream && response.body) {
      // Return the stream directly to the client
      return new Response(response.body, {
        headers: { 
          ...corsHeaders, 
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive'
        },
        status: response.status,
      });
    }

    const data = await response.json();
    
    return new Response(JSON.stringify(data), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: response.status,
    });
  } catch (error) {
    console.error("OpenAI Function Error:", error);
    return new Response(JSON.stringify({ error: error.message || 'Internal Server Error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}); 