const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.SR_PORT || 8091);
const ROOT = path.resolve(process.env.SR_DATA_DIR || 'd:\\xuexi\\sr-test');

const MIME = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
};

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const safeRel = reqPath === '/' ? '/meta.json' : reqPath;
    const fullPath = path.normalize(path.join(ROOT, safeRel));

    if (!fullPath.startsWith(ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    fs.stat(fullPath, (err, stat) => {
        if (err || !stat.isFile()) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.json' ? 'no-cache' : 'public, max-age=86400',
            'Content-Length': stat.size,
        });
        fs.createReadStream(fullPath).pipe(res);
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`SR tiles server running at http://localhost:${PORT}/ (root=${ROOT})`);
});
