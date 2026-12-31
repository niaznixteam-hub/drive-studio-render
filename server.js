const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 3000;
const CAP_14GB = 14 * 1024 * 1024 * 1024;
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));
let state = { masterAccount: null, backupFileId: null, lastBackupAt: null, accounts: [], gallery: [], logs: ['Ready.'], jobs: [] };
const sessions = new Map();
function auth(req, res, next) { const tok = (req.headers.authorization 
app.get('/health', (req, res) => res.json({ ok: true, awake: true }));
app.post('/api/auth/login', (req, res) => { const b = req.body 
