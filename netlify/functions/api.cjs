const serverless = require('serverless-http');
const { app, initDb } = require('../../backend/server');

let initPromise = null;

const expressHandler = serverless(app, {
  request(req, event) {
    if (event && event.rawUrl) {
      try {
        const parsed = new URL(event.rawUrl);
        req.url = parsed.pathname + parsed.search;
        return;
      } catch {
        // Fallback to path normalization below
      }
    }
    if (req.url && req.url.startsWith('/.netlify/functions/api')) {
      req.url = req.url.replace(/^\/\.netlify\/functions\/api/, '/api') || '/api';
    }
  }
});

exports.handler = async (event, context) => {
  if (!initPromise) {
    initPromise = initDb().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
  return expressHandler(event, context);
};
