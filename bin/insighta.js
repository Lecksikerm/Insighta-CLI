#!/usr/bin/env node
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const API_BASE_URL =
    process.env.INSIGHTA_API_BASE_URL ||
    'https://intellegence-query-engine-production.up.railway.app';
const CALLBACK_PORT = Number(process.env.INSIGHTA_CLI_CALLBACK_PORT || 9790);
const CALLBACK_HOST = process.env.INSIGHTA_CLI_CALLBACK_HOST || 'localhost';
const CALLBACK_BIND = process.env.INSIGHTA_CLI_CALLBACK_BIND || '0.0.0.0';
const CREDENTIALS_DIR = path.join(os.homedir(), '.insighta');
const CREDENTIALS_FILE = path.join(CREDENTIALS_DIR, 'credentials.json');

function base64Url(buffer) {
    return buffer
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function generatePkceVerifier() {
    return base64Url(crypto.randomBytes(32));
}

function readCredentials() {
    if (!fs.existsSync(CREDENTIALS_FILE)) {
        return null;
    }
    return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
}

function saveCredentials(credentials) {
    fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2));
}

async function api(pathname, options = {}) {
    const response = await fetch(`${API_BASE_URL}${pathname}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    });

    const payload = await response.json();
    if (!response.ok) {
        throw new Error(payload.message || 'API request failed');
    }
    return payload;
}

function openBrowser(url) {
    const cmd = process.platform === 'win32'
        ? 'cmd'
        : process.platform === 'darwin'
            ? 'open'
            : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
}

async function waitForRequestToken() {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const requestUrl = new URL(req.url, `http://${CALLBACK_HOST}:${CALLBACK_PORT}`);
            const requestToken =
                requestUrl.searchParams.get('request_token') ||
                requestUrl.searchParams.get('request_id');

            if (!requestToken) {
                res.statusCode = 400;
                res.end('Missing request token');
                return;
            }

            res.statusCode = 200;
            res.end('Insighta login complete. You can close this tab.');
            server.close(() => resolve(requestToken));
        });

        server.on('error', (error) => {
            if (error && error.code === 'EADDRINUSE') {
                reject(new Error(`Callback port ${CALLBACK_PORT} is already in use.`));
                return;
            }
            reject(error);
        });

        server.listen(CALLBACK_PORT, CALLBACK_BIND);
        setTimeout(() => {
            server.close(() => reject(new Error('Timed out waiting for login callback')));
        }, 120000);
    });
}

async function ensureAccessToken() {
    const creds = readCredentials();
    if (!creds) {
        throw new Error('Not logged in. Run: insighta login');
    }

    if (new Date(creds.accessTokenExpiresAt).getTime() > Date.now() + 10000) {
        return creds.accessToken;
    }

    const refreshed = await api('/api/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: creds.refreshToken })
    });

    const nextCreds = {
        ...creds,
        accessToken: refreshed.data.accessToken,
        refreshToken: refreshed.data.refreshToken,
        accessTokenExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        user: refreshed.data.user
    };

    saveCredentials(nextCreds);
    return nextCreds.accessToken;
}

async function login() {
    const codeVerifier = generatePkceVerifier();
    const callbackUrl = `http://${CALLBACK_HOST}:${CALLBACK_PORT}/callback`;
    const authUrl = new URL(`${API_BASE_URL}/api/auth/github`);
    authUrl.searchParams.set('interface', 'cli');
    authUrl.searchParams.set('code_verifier', codeVerifier);
    authUrl.searchParams.set('cli_redirect_uri', callbackUrl);

    console.log('Opening browser for GitHub authentication...');
    console.log(`Auth URL: ${authUrl.toString()}`);
    try {
        openBrowser(authUrl.toString());
    } catch (_error) {
        // URL already printed above.
    }

    const requestToken = await waitForRequestToken();
    const completion = await api('/api/auth/cli/complete', {
        method: 'POST',
        body: JSON.stringify({ request_token: requestToken })
    });

    const credentials = {
        apiBaseUrl: API_BASE_URL,
        accessToken: completion.data.accessToken,
        refreshToken: completion.data.refreshToken,
        accessTokenExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        user: completion.data.user
    };

    saveCredentials(credentials);
    console.log(`Logged in as ${credentials.user.email} (${credentials.user.role})`);
}

async function whoami() {
    const creds = readCredentials();
    if (!creds) {
        console.log('Not logged in.');
        return;
    }
    console.log(`${creds.user.email} (${creds.user.role})`);
}

async function getJson(pathname) {
    const token = await ensureAccessToken();
    const response = await api(pathname, {
        headers: {
            Authorization: `Bearer ${token}`
        }
    });
    console.log(JSON.stringify(response, null, 2));
}

async function exportCsv() {
    const token = await ensureAccessToken();
    const response = await fetch(`${API_BASE_URL}/api/v2/profiles/export`, {
        headers: {
            Authorization: `Bearer ${token}`
        }
    });

    if (!response.ok) {
        const text = await response.text();
        throw new Error(text || 'Export failed');
    }

    const csv = await response.text();
    fs.writeFileSync('profiles.csv', csv);
    console.log('Saved profiles.csv');
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);

    if (command === 'login') {
        await login();
        return;
    }

    if (command === 'whoami') {
        await whoami();
        return;
    }

    if (command === 'logout') {
        if (fs.existsSync(CREDENTIALS_FILE)) {
            fs.unlinkSync(CREDENTIALS_FILE);
        }
        console.log('Logged out.');
        return;
    }

    if (command === 'profiles') {
        const action = rest[0] || 'list';
        const query = rest.slice(1).join('&');

        if (action === 'list') {
            await getJson(`/api/v2/profiles${query ? `?${query}` : ''}`);
            return;
        }

        if (action === 'search') {
            await getJson(`/api/v2/profiles/search?${query}`);
            return;
        }

        if (action === 'export') {
            await exportCsv();
            return;
        }
    }

    console.log('Usage: insighta <login|whoami|profiles|logout>');
    process.exitCode = 1;
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
