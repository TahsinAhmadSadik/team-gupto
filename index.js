'use strict';

const express = require('express');
const { handleEvent } = require('./sessionStore');

const app = express();
app.disable('x-powered-by');

app.use(express.json({ limit: '2mb' }));

// Catch invalid JSON syntax errors from body-parser
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }
  next(err);
});

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.post('/decide', async (req, res) => {
  try {
    const result = await handleEvent(req.body);
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error('Unexpected error on /decide:', e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Night Watch listening on 0.0.0.0:${PORT}`);
});