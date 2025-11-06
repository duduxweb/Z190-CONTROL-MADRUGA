// server.js (versão com Auth upstream)
// Uso: npm i express http-proxy-middleware
//      node server.js
// Painel: http://localhost:3000/z190_colorbars_panel_fixed.html

const express = require('express');
const path = require('path');
const { createProxyMiddleware } = require('http-proxy-middleware');

const CAMERA_IP   = '192.168.9.105';
const AUTH_USER   = 'admin';
const AUTH_PASS   = 'ABCD1234';
const PORT        = 3000;

const basicAuth = 'Basic ' + Buffer.from(`${AUTH_USER}:${AUTH_PASS}`).toString('base64');
const app = express();

// 1) Servir os arquivos locais (HTML + savona.min.js) desta pasta
app.use('/', express.static(__dirname));

// 2) Proxy para QUALQUER rota não servida localmente -> câmera
app.use('/', createProxyMiddleware({
  target: `http://${CAMERA_IP}`,
  changeOrigin: true,
  ws: true,
  logLevel: 'silent', // altere para 'debug' se quiser log detalhado
  onProxyReq: (proxyReq, req, res) => {
    // Força Basic Auth em TODAS as requisições encaminhadas
    proxyReq.setHeader('Authorization', basicAuth);
    proxyReq.setHeader('X-Forwarded-Host', req.headers.host || 'localhost:3000');
    proxyReq.setHeader('X-Forwarded-Proto', 'http');
    // Alguns firmwares são sensíveis a cabeçalhos faltando:
    if (!proxyReq.getHeader('Accept')) proxyReq.setHeader('Accept', '*/*');
    if (!proxyReq.getHeader('User-Agent')) proxyReq.setHeader('User-Agent', 'Mozilla/5.0');
    if (!proxyReq.getHeader('Referer')) proxyReq.setHeader('Referer', `http://${CAMERA_IP}/`);
  },
  onProxyReqWs: (proxyReq, req, socket, options, head) => {
    // Força Basic Auth também nos WebSockets (notify)
    proxyReq.setHeader('Authorization', basicAuth);
  },
  onError: (err, req, res) => {
    res.status(502).send('Proxy error: ' + err.message);
  }
}));

app.listen(PORT, () => {
  console.log(`Servidor no ar:  http://localhost:${PORT}`);
  console.log(`Proxy -> Camera: http://${CAMERA_IP} (com Basic Auth upstream)`);
});
