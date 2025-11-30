// backend/index.js
require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Stripe = require('stripe');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// file upload storage
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const storage = multer.diskStorage({
  destination: function (req, file, cb) { cb(null, uploadDir); },
  filename: function (req, file, cb) {
    const safe = Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9.\-]/g,'_');
    cb(null, safe);
  }
});
const upload = multer({ storage });

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl) console.error('❌ SUPABASE_URL missing');
if (!supabaseServiceKey) console.error('❌ SUPABASE_SERVICE_ROLE_KEY missing');
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const stripeSecret = process.env.STRIPE_SECRET_KEY || '';
const stripe = stripeSecret ? Stripe(stripeSecret) : null;

/**
 * requireAuth middleware
 * - If Authorization: Bearer <token> is provided, validate token via Supabase and set req.userId = user.id
 * - Otherwise fall back to x-user-id header for dev convenience
 */
async function requireAuth(req, res, next) {
  try {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
      const token = auth.split(' ')[1];
      // supabase.auth.getUser(token) validates token and returns user
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user) {
        console.warn('[auth] invalid token', error?.message || 'no user');
        // fall through to check x-user-id header as fallback
      } else {
        req.userId = data.user.id;
        return next();
      }
    }

    // fallback: x-user-id header (legacy/dev)
    const userId = req.headers['x-user-id'] || req.body?.user_id || null;
    if (!userId) return res.status(401).json({ error: 'user id required (pass Authorization Bearer <token> or x-user-id header)' });
    req.userId = userId;
    return next();
  } catch (err) {
    console.error('[auth] unexpected', err);
    return res.status(500).json({ error: 'auth error', details: err?.message || String(err) });
  }
}

// serve uploads (dev only)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

/**
 * POST /api/upload
 * multipart/form-data: file, title, description
 * header: Authorization: Bearer <token> OR x-user-id
 */
app.post('/api/upload', upload.single('file'), requireAuth, async (req, res) => {
  try {
    const { title, description } = req.body;
    const user_id = req.userId;
    let file_url = null;
    if (req.file) file_url = `/uploads/${req.file.filename}`;

    const insert = await supabase.from('tasks').insert([{
      user_id, title, description, file_url
    }]).select().maybeSingle();

    if (insert.error) {
      console.error('[upload] supabase error', insert.error);
      return res.status(500).json({ error: 'upload failed', details: insert.error.message || insert.error });
    }

    return res.json({ task: insert.data || null });
  } catch (err) {
    console.error('[upload] unexpected', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'upload failed', details: err?.message || String(err) });
  }
});

/**
 * GET /api/evaluations
 * header: Authorization: Bearer <token> OR x-user-id
 * returns evaluations for the user (joins tasks)
 */
app.get('/api/evaluations', requireAuth, async (req, res) => {
  try {
    const user_id = req.userId;
    console.log('[api/evaluations] fetching for user', user_id);

    const result = await supabase
      .from('evaluations')
      .select('id,score,unlocked,created_at,task_id,full_report,strengths,improvements,tasks!inner(id,user_id,title,file_url,description)')
      .eq('tasks.user_id', user_id)
      .order('created_at', { ascending: false });

    console.log('[api/evaluations] supabase result:', result.error ? result.error : `rows=${(result.data||[]).length}`);

    if (result.error) {
      return res.status(500).json({ error: 'supabase error', details: result.error.message || result.error });
    }

    return res.json({ evaluations: result.data || [] });
  } catch (err) {
    console.error('[api/evaluations] unexpected', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'failed to fetch evaluations', details: err?.message || String(err) });
  }
});

/**
 * GET /api/evaluation/:id
 * header: Authorization: Bearer <token> OR x-user-id
 */
app.get('/api/evaluation/:id', requireAuth, async (req, res) => {
  try {
    const evalId = req.params.id;
    const user_id = req.userId;
    const { data, error } = await supabase
      .from('evaluations')
      .select('*, tasks(id,user_id,title,description,file_url)')
      .eq('id', evalId)
      .maybeSingle();

    if (error) {
      console.error('[api/evaluation/:id] supabase error', error);
      return res.status(500).json({ error: 'supabase error', details: error.message || error });
    }
    if (!data) return res.status(404).json({ error: 'not found' });
    if (data.tasks?.user_id !== user_id) return res.status(403).json({ error: 'forbidden' });
    res.json({ evaluation: data });
  } catch (err) {
    console.error('[api/evaluation/:id] unexpected', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'failed to fetch', details: err?.message || String(err) });
  }
});

/**
 * POST /api/evaluate
 * body: { taskId } OR { title, description, user_id }
 * Calls LLM (OpenAI) if OPENAI_API_KEY set, otherwise fallback fake eval.
 */
app.post('/api/evaluate', async (req, res) => {
  try {
    const { taskId, title, description, user_id } = req.body || {};
    console.log('[api/evaluate] incoming', { taskId, title: Boolean(title), descriptionLength: description ? description.length : 0, user_id });

    // resolve task description if taskId provided
    let resolvedTitle = title;
    let resolvedDescription = description;
    let taskIdUsed = taskId;

    if (taskId) {
      const t = await supabase.from('tasks').select().eq('id', taskId).maybeSingle();
      if (t.error) {
        console.error('[api/evaluate] error fetching task:', t.error);
      } else {
        resolvedTitle = t.data?.title || resolvedTitle;
        resolvedDescription = t.data?.description || resolvedDescription;
      }
    } else if (user_id) {
      // create a task entry if none provided
      const ins = await supabase.from('tasks').insert([{ user_id, title: resolvedTitle || null, description: resolvedDescription || null }]).select().maybeSingle();
      if (ins.error) console.error('[api/evaluate] error creating task:', ins.error);
      else taskIdUsed = ins.data?.id;
    }

    if (!resolvedDescription) {
      return res.status(400).json({ error: 'description required' });
    }

    const openaiKey = process.env.OPENAI_API_KEY;
    if (!openaiKey) {
      console.warn('[api/evaluate] OPENAI_API_KEY not set — returning fakeEval');
      const fakeEval = {
        score: 75,
        strengths: ['Code compiles logically', 'Readable structure'],
        improvements: ['Add more comments', 'Consider edge cases'],
        full_report: 'Detailed report is locked behind payment.',
        unlocked: false
      };
      await supabase.from('evaluations').insert([{
        task_id: taskIdUsed,
        score: fakeEval.score,
        strengths: fakeEval.strengths,
        improvements: fakeEval.improvements,
        full_report: fakeEval.full_report,
        unlocked: false
      }]);
      return res.json({ evaluation: fakeEval });
    }

    // Build prompt
    const prompt = `
You are an expert code reviewer. Evaluate the following coding task and return valid JSON ONLY:
{ score: number (0-100), strengths: array, improvements: array, full_report: string }
Task title: ${resolvedTitle || '(no title)'}
Task description:
${resolvedDescription}
Return ONLY a JSON object.
`;

    // Call OpenAI Chat Completions
    const openaiResp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini', // change if unavailable in your account
        messages: [{ role: 'system', content: 'You are an expert code reviewer.' }, { role: 'user', content: prompt }],
        max_tokens: 800,
        temperature: 0.2
      })
    });

    if (!openaiResp.ok) {
      const text = await openaiResp.text().catch(()=>'<no-body>');
      console.error('[api/evaluate] OpenAI returned non-OK:', openaiResp.status, text);
      return res.status(502).json({ error: 'LLM error', details: `OpenAI status ${openaiResp.status}`, bodyPreview: text.slice(0,1000) });
    }

    const openaiJson = await openaiResp.json().catch(e => {
      console.error('[api/evaluate] failed parsing OpenAI JSON', e);
      return null;
    });
    const reply = openaiJson?.choices?.[0]?.message?.content || openaiJson?.choices?.[0]?.text;

    if (!reply) {
      console.error('[api/evaluate] OpenAI reply missing - raw:', JSON.stringify(openaiJson));
      return res.status(502).json({ error: 'LLM error', details: 'Empty reply from LLM', raw: openaiJson });
    }

    // Try parsing JSON out of the reply
    let parsed = null;
    try {
      parsed = JSON.parse(reply);
    } catch (err) {
      const m = String(reply).match(/\{[\s\S]*\}/);
      if (m) {
        try { parsed = JSON.parse(m[0]); } catch(e2) { parsed = null; }
      }
    }
    if (!parsed) {
      console.error('[api/evaluate] Could not parse LLM output as JSON. Reply preview:', String(reply).slice(0,1000));
      return res.status(502).json({ error: 'LLM error', details: 'Invalid JSON from LLM', replyPreview: String(reply).slice(0,1000) });
    }

    // normalize fields
    parsed.strengths = parsed.strengths || [];
    parsed.improvements = parsed.improvements || [];
    parsed.score = parsed.score || 0;
    parsed.full_report = parsed.full_report || parsed.fullReport || '';

    // Save evaluation (server side)
   // Save evaluation (server side) — replace existing insert block with this
const evalInsert = await supabase
  .from('evaluations')
  .insert([{
    task_id: taskIdUsed,
    score: parsed.score,
    strengths: parsed.strengths,
    improvements: parsed.improvements,
    full_report: parsed.full_report,
    unlocked: false
  }])
  // explicitly request id back to be sure we receive it
  .select('id')
  .maybeSingle();

if (evalInsert.error) {
  console.error('[api/evaluate] supabase insert error:', evalInsert.error);
  // still return evaluation to client but without id (or consider returning 500)
  parsed.id = parsed.id || null;
} else {
  parsed.id = evalInsert.data?.id || parsed.id || null;
}

return res.json({ evaluation: parsed });


  } catch (err) {
    console.error('[api/evaluate] unexpected error:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'server error', details: err?.message || String(err) });
  }
});

/**
 * POST /api/create-checkout
 * body: { evaluationId, success_url, cancel_url }
 * Returns Stripe session url. Requires STRIPE_SECRET_KEY in backend env.
 */
app.post('/api/create-checkout', async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'stripe not configured' });
    const { evaluationId, success_url, cancel_url } = req.body;
    if (!evaluationId) return res.status(400).json({ error: 'evaluationId required' });
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{ price_data: { currency: 'usd', product_data: { name: 'Full Evaluation Report' }, unit_amount: 499 }, quantity: 1 }],
      mode: 'payment',
      success_url: success_url || `${process.env.FRONTEND_URL}/pay-success?session_id={CHECKOUT_SESSION_ID}&eval=${evaluationId}`,
      cancel_url: cancel_url || `${process.env.FRONTEND_URL}/pay-cancel`,
      metadata: { evaluationId }
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('[create-checkout] unexpected', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'stripe error', details: err?.message || String(err) });
  }
});

/**
 * POST /webhook
 * Stripe webhook endpoint to mark evaluation unlocked
 * Ensure body is raw; we use bodyParser.raw for this route.
 */
app.post('/webhook', bodyParser.raw({ type: 'application/json' }), async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: 'stripe not configured' });
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } catch (e) {
      console.error('Webhook signature failed', e.message);
      return res.status(400).json({ error: `Webhook Error: ${e.message}` });
    }
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const evaluationId = session.metadata?.evaluationId;
      if (evaluationId) {
        await supabase.from('evaluations').update({ unlocked: true }).eq('id', evaluationId);
        await supabase.from('payments').insert([{ evaluation_id: evaluationId, amount: session.amount_total, currency: session.currency, provider: 'stripe', status: 'complete' }]);
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error('[webhook] unexpected', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'webhook error', details: err?.message || String(err) });
  }
});

const port = process.env.PORT || 8787;
app.listen(port, ()=> console.log('Backend running on', port));
