require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());

// Serve static site files
app.use(express.static(path.join(__dirname)));

// Route /api/:fn → api/:fn.js
app.all('/api/:fn', async (req, res) => {
    try {
        const handler = require(path.join(__dirname, 'api', req.params.fn));
        await handler(req, res);
    } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') {
            return res.status(404).json({ error: 'API route not found' });
        }
        console.error('[server error]', err.message);
        res.status(500).json({ error: 'Internal server error' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`\n  Site running at → http://localhost:${PORT}\n`);
});
