'use strict';
// Website backends: the Nginx rewrite (whole website or one path, and back), names, and the
// service's walls.
const { useTempData } = require('../helpers');
useTempData();
const test = require('node:test');
const assert = require('node:assert/strict');
const nginx = require('../../lib/nginx');
const be = require('../../lib/site-backend');

const STATIC = nginx._test.siteConfig({ domain: 'dev.example.com', serverNames: ['dev.example.com'], type: 'static', root: '/var/www/dev.example.com/public_html' });
// What certbot leaves: the https block has the location, the http block only redirects.
const CERTBOT = `server {
    server_name dev.example.com;
    root /var/www/dev.example.com/public_html;
    location / {
        try_files $uri $uri/ =404;
    }
    listen 443 ssl; # managed by Certbot
}
server {
    if ($host = dev.example.com) {
        return 301 https://$host$request_uri;
    } # managed by Certbot
    listen 80;
    server_name dev.example.com;
    return 404; # managed by Certbot
}
`;

test('the whole website goes to the backend, and comes back exactly', () => {
  const on = be._route(STATIC, 5003, '/');
  assert.match(on, /location \/ \{ # serverboy-backend was:/);
  assert.match(on, /proxy_pass http:\/\/127\.0\.0\.1:5003;/);
  assert.doesNotMatch(on, /try_files/);
  assert.match(on, /location ~ \/\\\.\(\?!well-known\) \{\s*deny all;/, 'dotfiles (.env) stay hidden');
  assert.equal(be._unroute(on), STATIC);
  // Again with another port: replaced, not stacked.
  const again = be._route(on, 5004, '/');
  assert.equal((again.match(/proxy_pass/g) || []).length, 1);
  assert.match(again, /127\.0\.0\.1:5004/);
  assert.equal(be._unroute(again), STATIC);
});

test('one path goes to the backend; the rest stays as files', () => {
  const on = be._route(STATIC, 5001, '/api/');
  assert.match(on, /location \/api\/ \{ # serverboy-backend\n\s+proxy_pass http:\/\/127\.0\.0\.1:5001;/);
  assert.match(on, /try_files \$uri \$uri\/ =404;/);
  assert.equal(be._unroute(on), STATIC);
  // Switching from a path to the whole website.
  const whole = be._route(on, 5001, '/');
  assert.doesNotMatch(whole, /location \/api\//);
  assert.equal(be._unroute(whole), STATIC);
});

test('with HTTPS (certbot), the https block is forwarded and the redirect is untouched', () => {
  const on = be._route(CERTBOT, 5002, '/');
  assert.equal((on.match(/proxy_pass/g) || []).length, 1);
  assert.match(on, /return 301 https:\/\/\$host\$request_uri;/);
  assert.equal(be._unroute(on), CERTBOT);
});

test('a config without "location /" is refused', () => {
  assert.throws(() => be._route('server {\n    return 404;\n}\n', 5000, '/'), /no "location \/" block/);
});

test('paths', () => {
  assert.equal(be._cleanPath('/'), '/');
  assert.equal(be._cleanPath(''), '/');
  assert.equal(be._cleanPath('api'), '/api/');
  assert.equal(be._cleanPath('/api/v1/'), '/api/v1/');
  for (const bad of ['/../etc', '/a b', '/a;b', '/api{', '/~x']) assert.throws(() => be._cleanPath(bad), /Path must be/);
});

test('one system user and unit per website, and only its own folder', () => {
  const n = be.names('dev-priya.example.com');
  assert.match(n.user, /^sbs-[0-9a-f]{10}$/);
  assert.equal(n.user, be.names('dev-priya.example.com').user);
  assert.notEqual(n.user, be.names('other.example.com').user);
  assert.equal(n.unit, 'serverboy-site-dev-priya.example.com.service');
  assert.throws(() => be.names('../etc'), /./);
  assert.equal(be.siteHome('a.com', '/var/www/a.com/public_html'), '/var/www/a.com');
  assert.throws(() => be.siteHome('a.com', '/var/www/b.com/public_html'), /own folder/);
  assert.throws(() => be.siteHome('a.com', '/var/www/a.com-evil'), /own folder/);
  assert.throws(() => be.siteHome('a.com', ''), /own folder/);
});

test('the service has no way to more rights, and sees only its website', () => {
  const n = be.names('a.com');
  const unit = be._unitText(n, { dir: '/var/www/a.com/public_html', home: '/var/www/a.com', port: 5000, startCmd: 'npm start' });
  assert.match(unit, new RegExp(`^User=${n.user}$`, 'm'));
  for (const line of ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'TemporaryFileSystem=/var/www:ro', 'BindPaths=/var/www/a.com', 'Environment=PORT=5000']) assert.ok(unit.includes(line), line);
  assert.match(unit, /InaccessiblePaths=.*-\/var\/lib\/serverboy\b/);
  assert.doesNotMatch(unit, /User=root/);
});
